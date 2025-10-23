import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { AfterimagePass } from 'three/addons/postprocessing/AfterimagePass.js';

// Scene root
const scene = new THREE.Scene();

// Background plane settings (attached to camera)
const BG_Z = 10; // distance in front of camera (camera space)
const BG_HOVER_X = 0.6; // hover parallax amount (camera space units)
const BG_HOVER_Y = 0; // disabled vertical parallax
let bgBaseX = 0; // base offset (for slide transitions)
let bgBaseY = 0;
let bgBaseRotation = 0; // rotation for motion blur
let bgBaseScale = 1; // scale for zoom effect
let hoverNdcX = 0; // -1..1 from mouse
let hoverNdcY = 0;

// Load multiple background images for transition effects
const bgTexLoader = new THREE.TextureLoader();
const BG_IMAGES = ['./img/neon.webp', './img/bg.jpg'];
let bgTextures = [];
let bgPlane = null;
let bgPlaneNext = null; // For transitions
let currentBgIndex = 0;

function updateBackgroundPlane(plane) {
  if (!plane || !camera) return;
  const distance = Math.abs(plane.position.z); // plane is in camera space
  const fovRad = THREE.MathUtils.degToRad(camera.fov);
  const height = 2 * Math.tan(fovRad / 2) * distance;
  const width = height * camera.aspect;
  const cover = 1.06; // small margin like CSS background-size: cover
  plane.scale.set(width * cover, height * cover, 1);
}

function createBgPlane(texture) {
  const geo = new THREE.PlaneGeometry(1, 1);
  const mat = new THREE.MeshBasicMaterial({ map: texture, depthWrite: false, depthTest: false });
  const plane = new THREE.Mesh(geo, mat);
  plane.position.set(0, 0, -BG_Z);
  plane.renderOrder = -1000;
  return plane;
}

// Load both background textures
Promise.all(BG_IMAGES.map(path => 
  new Promise((resolve) => {
    bgTexLoader.load(path, (tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      resolve(tex);
    });
  })
)).then((textures) => {
  bgTextures = textures;
  bgPlane = createBgPlane(bgTextures[currentBgIndex]);
  if (camera) camera.add(bgPlane);
  else setTimeout(() => camera && camera.add(bgPlane), 0);
  updateBackgroundPlane(bgPlane);
});

// Renderer: transparency to show CSS bg, high-quality shadows and tone mapping
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;
renderer.physicallyCorrectLights = true;
renderer.setClearColor(0x000000, 0); // keep canvas transparent so CSS bg shows

document.body.appendChild(renderer.domElement);

// Camera: perspective with dynamic aspect
const camera = new THREE.PerspectiveCamera(80, window.innerWidth / window.innerHeight, 0.1, 2000);
scene.add(camera);

// Postprocessing (used only during transitions)
let composer;
let afterimagePass;
function buildComposer(damp = 0.98) {
  const target = new THREE.WebGLRenderTarget(window.innerWidth, window.innerHeight, {
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    depthBuffer: true,
    stencilBuffer: false
  });
  composer = new EffectComposer(renderer, target);
  const renderPass = new RenderPass(scene, camera);
  renderPass.clear = true;
  renderPass.clearColor = new THREE.Color(0x000000);
  renderPass.clearAlpha = 0; // transparent clear for CSS bg
  composer.addPass(renderPass);
  afterimagePass = new AfterimagePass(damp);
  composer.addPass(afterimagePass);
  composer.setSize(window.innerWidth, window.innerHeight);
}
buildComposer(0.98); // minimal trail by default (unused until enabled)

// Key lights: hemisphere for ambient sky/ground, directional for key + shadows
const hemiLight = new THREE.HemisphereLight(0xb1e1ff, 0x1a1a1a, 0.35);
scene.add(hemiLight);
const dirLight = new THREE.DirectionalLight(0xffffff, 1.0);
dirLight.position.set(5, 10, 7);
dirLight.castShadow = true;
dirLight.shadow.mapSize.set(2048, 2048);
dirLight.shadow.camera.near = 0.1;
dirLight.shadow.camera.far = 100;
dirLight.shadow.normalBias = 0.02;
scene.add(dirLight);

// Model state and base orientation (baseRotX for pitch, baseRotY for yaw)
let model = null;
let ground = null;
let baseRotX = 0;
let baseRotY = 0;
let currentYOffset = 0;

// Hover-driven rotation offsets
let targetRotX = 0; // pitch offset from mouse
let targetRotY = 0; // yaw offset from mouse
let isHovering = false;
let lastPointerMoveMs = performance.now();

// Idle motion config (auto left-right when pointer idle)
const IDLE_AFTER_MS = 2000;
const IDLE_YAW_SPEED_RAD = 0.4;  // radians per second (continuous yaw)
let idleYawAngle = 0;            // accumulated idle yaw offset
let lastFrameTimeMs = performance.now();

// Pitch clamp (restrict up and down movement)
const MIN_PITCH = -0.13; // allow stronger nose-up (front lifted, rear lower)
const MAX_PITCH = 0; // limit forward tilt

// Model switching and transition state
const MODELS = ['./BlendModel/car.glb', './BlendModel/f1.glb'];
// Per-model yaw offsets to ensure front-left view (adjust based on model's natural forward direction)
const MODEL_YAW_OFFSETS = [
  -Math.PI / 3 ,           // car.glb: -60deg (front-left) - keep unchanged
  Math.PI / 3              // f1.glb: 60deg (mirrored angle for front-left)
];
let currentModelIndex = 0;
let blurActiveMs = 0;
// Crossfade transition with minimal motion
let isTransitioning = false;
let transitionStartMs = 0;
const transitionDurationMs = 600;
let oldModel = null;
let oldGround = null;
let nextPreloadedScene = null;
let transitionDirection = -1; // -1 = left, +1 = right
// Motion blur tuning
const BLUR_DAMP = 0.72; // Balanced blur - visible motion without excessive darkening

// Frame the camera around any loaded object and recenter it at origin
function fitCameraToObject(object) {
  object.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(object);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());

  // Place object so its center sits at world origin
  object.position.set(-center.x, -center.y, -center.z);

  // Compute camera distance for desired framing and move camera slightly farther
  const maxDim = Math.max(size.x, size.y, size.z);
  const fov = THREE.MathUtils.degToRad(camera.fov);
  let cameraZ = Math.abs(maxDim / (2 * Math.tan(fov / 2)));
  cameraZ *= 1.55; // farther framing

  camera.position.set(0, maxDim * 0.25, cameraZ);
  camera.lookAt(0, 0, 0);
  updateBackgroundPlane();
}

// Dispose helpers to free GPU memory when switching models
function disposeObject(obj) {
  obj.traverse((child) => {
    if (child.isMesh) {
      if (child.geometry) child.geometry.dispose();
      if (child.material) {
        const mats = Array.isArray(child.material) ? child.material : [child.material];
        mats.forEach((m) => {
          if (m.map) m.map.dispose();
          if (m.normalMap) m.normalMap.dispose();
          if (m.roughnessMap) m.roughnessMap.dispose();
          if (m.metalnessMap) m.metalnessMap.dispose();
          if (m.aoMap) m.aoMap.dispose();
          if (m.emissiveMap) m.emissiveMap.dispose();
          if (m.dispose) m.dispose();
        });
      }
    }
  });
}

// GLB loader (promise-based)
const loader = new GLTFLoader();
function loadGLB(path) {
  return new Promise((resolve, reject) => {
    loader.load(path, (gltf) => resolve(gltf.scene), undefined, reject);
  });
}

// Prepare and add a model to the scene (removing previous once new is ready)
function setupModel(newModel) {
  // Remove previous model and ground only now (no blank gap before load)
  if (model) {
    scene.remove(model);
    disposeObject(model);
    model = null;
  }
  if (ground) {
    scene.remove(ground);
    ground.geometry.dispose();
    ground.material.dispose();
    ground = null;
  }

  model = newModel;
  model.traverse((obj) => {
    if (obj.isMesh) {
      obj.castShadow = true;
      obj.receiveShadow = true;
      if (obj.material && 'envMapIntensity' in obj.material) {
        obj.material.envMapIntensity = 1.15; // reflection strength
      }
    }
  });

  // Scale model
  const scaleFactor = 1.35;
  model.scale.setScalar(scaleFactor);

  scene.add(model);
  fitCameraToObject(model);

  // Lower the model slightly so it sits visually lower on screen
  model.updateMatrixWorld(true);
  const bbox = new THREE.Box3().setFromObject(model);
  const size = bbox.getSize(new THREE.Vector3());
  currentYOffset = size.y * 0.08;
  model.position.y -= currentYOffset;

  // Reset accumulated idle rotation and hover offsets
  idleYawAngle = 0;
  targetRotX = 0;
  targetRotY = 0;
  
  // Default view: front-left three-quarter (yaw) and nose-up (pitch)
  // Use per-model yaw offset to ensure both models show front-left correctly
  baseRotY = MODEL_YAW_OFFSETS[currentModelIndex];
  baseRotX = -0.28;          // nose-up so rear sits lower
  model.rotation.set(baseRotX, baseRotY, 0);  // set all rotations explicitly

  // Aim the key light at the model's center
  dirLight.target.position.set(0, -currentYOffset, 0);
  scene.add(dirLight.target);

  // Transparent ground for contact shadows over CSS background
  const groundY = bbox.min.y + 0.01; // just under the lowest point
  ground = new THREE.Mesh(
    new THREE.PlaneGeometry(100, 100),
    new THREE.ShadowMaterial({ opacity: 0.5 })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = groundY;
  ground.receiveShadow = true;
  scene.add(ground);

  // Look slightly above model center so model appears lower in frame
  const viewDownshift = size.y * 1;
  camera.lookAt(0, -currentYOffset + viewDownshift, 0);
  updateBackgroundPlane();
}

// Environment lighting: prefer HDR, fall back to JPG (from CSS bg) to keep reflections cohesive
const pmrem = new THREE.PMREMGenerator(renderer);
new RGBELoader().load(
  './img/env.hdr',
  (hdr) => {
    const envMap = pmrem.fromEquirectangular(hdr).texture;
    hdr.dispose();
    scene.environment = envMap; // keep scene.background transparent for CSS bg
  },
  undefined,
  () => {
    // Fallback: approximate environment from LDR background image
    new THREE.TextureLoader().load(
      './img/bg.jpg',
      (tex) => {
        tex.mapping = THREE.EquirectangularReflectionMapping;
        const envMap = pmrem.fromEquirectangular(tex).texture;
        tex.dispose();
        scene.environment = envMap;
      }
    );
  }
);

// Keep renderer and camera responsive
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  if (composer) composer.setSize(window.innerWidth, window.innerHeight);
  if (bgPlane) updateBackgroundPlane(bgPlane);
  if (bgPlaneNext) updateBackgroundPlane(bgPlaneNext);
});

// Hover interactions: compute normalized device coords relative to canvas
renderer.domElement.addEventListener('mouseenter', () => { isHovering = true; });
renderer.domElement.addEventListener('mouseleave', () => { isHovering = false; });
renderer.domElement.addEventListener('mousemove', (event) => {
  lastPointerMoveMs = performance.now();
  const rect = renderer.domElement.getBoundingClientRect();
  const x = (event.clientX - rect.left) / rect.width;  // 0..1
  const y = (event.clientY - rect.top) / rect.height;  // 0..1

  hoverNdcX = (x - 0.5) * 2; // -1..1 (left/right)
  hoverNdcY = (y - 0.5) * 2; // -1..1 (up/down)

  // Map mouse to yaw only (pitch disabled)
  targetRotY = hoverNdcX * 0.5;     // yaw (left/right)
  targetRotX = 0;                   // pitch disabled (no up/down)
});

function startTransition(dir) {
  if (!model || !nextPreloadedScene || isTransitioning || bgTextures.length === 0) return;
  isTransitioning = true;
  transitionStartMs = performance.now();
  transitionDirection = dir === 1 ? 1 : -1;
  
  // Store old model and ground
  oldModel = model;
  oldGround = ground;
  
  // Setup new model immediately at center
  setupModel(nextPreloadedScene);
  nextPreloadedScene = null;
  
  // Make new model initially transparent
  model.traverse((obj) => {
    if (obj.isMesh && obj.material) {
      obj.material.transparent = true;
      obj.material.opacity = 0;
    }
  });
  
  // Create new background for transition
  const nextBgIndex = (currentBgIndex + 1) % bgTextures.length;
  if (bgTextures[nextBgIndex]) {
    bgPlaneNext = createBgPlane(bgTextures[nextBgIndex]);
    if (camera) {
      camera.add(bgPlaneNext);
      updateBackgroundPlane(bgPlaneNext);
      // Position new background offscreen based on direction
      const screenWidth = 25; // Approximate screen width in camera space
      bgPlaneNext.position.x = -transitionDirection * screenWidth;
      bgPlaneNext.renderOrder = -999; // Slightly in front of old bg
    }
    currentBgIndex = nextBgIndex;
  }
  
  // Enable strong blur for the transition
  buildComposer(BLUR_DAMP);
  blurActiveMs = transitionDurationMs + 300; // Keep blur active longer
  bgBaseX = 0;
  bgBaseY = 0;
  bgBaseRotation = 0;
  bgBaseScale = 1;
}

// Wire next button (>) to crossfade to next model
const nextBtn = document.querySelector('.left');
if (nextBtn) {
  nextBtn.addEventListener('click', async () => {
    if (isTransitioning) return;
    const nextIndex = (currentModelIndex + 1) % MODELS.length;
    try {
      nextPreloadedScene = await loadGLB(MODELS[nextIndex]);
      currentModelIndex = nextIndex;
      startTransition(-1);
    } catch (e) {
      console.error('Failed to preload model:', e);
    }
  });
}

// Wire previous button (<) to crossfade to previous model
const prevBtn = document.querySelector('.right');
if (prevBtn) {
  prevBtn.addEventListener('click', async () => {
    if (isTransitioning) return;
    const prevIndex = (currentModelIndex - 1 + MODELS.length) % MODELS.length;
    try {
      nextPreloadedScene = await loadGLB(MODELS[prevIndex]);
      currentModelIndex = prevIndex;
      startTransition(1);
    } catch (e) {
      console.error('Failed to preload model:', e);
    }
  });
}

// Initial model load
loadGLB(MODELS[currentModelIndex]).then(setupModel).catch((e) => console.error('Initial load failed:', e));

// Animation: ease towards base + hover offsets, with pitch clamped; auto yaw when idle; slide-out/in when active
function animate() {
  requestAnimationFrame(animate);

  if (model) {
    const easing = 0.1;

    // Time step for idle rotation
    const now = performance.now();
    const deltaSec = (now - lastFrameTimeMs) / 5000;
    lastFrameTimeMs = now;

    // Desired orientation (base orientation + mouse offsets)
    let desiredX = baseRotX + targetRotX;
    let desiredY = baseRotY + targetRotY;

    // Continuous 360° yaw when idle (no vertical motion)
    const pointerInactive = now - lastPointerMoveMs > IDLE_AFTER_MS;
    const isIdle = !isHovering || pointerInactive;
    if (isIdle && !isTransitioning) {
      idleYawAngle += IDLE_YAW_SPEED_RAD * deltaSec;
      if (idleYawAngle > Math.PI * 2) idleYawAngle -= Math.PI * 2;
    } else if (idleYawAngle !== 0 && !isTransitioning) {
      baseRotY += idleYawAngle;
      idleYawAngle = 0;
    }
    desiredY += idleYawAngle;

    // Clamp pitch so it cannot tilt too far down or up
    if (desiredX < MIN_PITCH) desiredX = MIN_PITCH;
    if (desiredX > MAX_PITCH) desiredX = MAX_PITCH;

    // Smoothly ease to the desired orientation
    model.rotation.x += (desiredX - model.rotation.x) * easing;
    model.rotation.y += (desiredY - model.rotation.y) * easing;

    // When not hovering, gently return toward base
    if (!isHovering && !isTransitioning) {
      targetRotX *= 0.9;
      targetRotY *= 0.9;
    }

    // Handle crossfade transition
    if (isTransitioning) {
      const t = Math.min(1, (now - transitionStartMs) / transitionDurationMs);
      // easeInOutCubic
      const tt = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      
      // Rotation amount for motion blur effect - increased for visible blur trails
      const rotationAmount = transitionDirection * 0.25; // More rotation for visible blur
      
      // Fade out old model with rotation (no sliding)
      if (oldModel) {
        // Rotate old model as it fades out - faster rotation for blur
        oldModel.rotation.y += rotationAmount * (1 - tt) * 0.25;
        
        oldModel.traverse((obj) => {
          if (obj.isMesh && obj.material) {
            // Faster fade out in first half
            obj.material.opacity = Math.pow(1 - tt, 1.5);
          }
        });
      }
      
      // Fade in new model at center with counter-rotation - faster for blur
      model.rotation.y += rotationAmount * tt * 0.25;
      
      model.traverse((obj) => {
        if (obj.isMesh && obj.material) {
          // Slower fade in during second half
          obj.material.opacity = Math.pow(tt, 2);
        }
      });
      
      // Animate backgrounds sliding with motion blur
      const screenWidth = 25;
      
      // Slide old background out
      if (bgPlane) {
        bgPlane.position.x = transitionDirection * screenWidth * tt;
      }
      
      // Slide new background in from opposite side
      if (bgPlaneNext) {
        bgPlaneNext.position.x = -transitionDirection * screenWidth * (1 - tt);
      }
      
      // Add zoom effect for intensity
      bgBaseScale = 1 + Math.sin(tt * Math.PI) * 0.2;
      bgBaseY = 0;
      bgBaseRotation = 0;
      
      // Keep blur active throughout transition, fade at very end
      if (t > 0.85) {
        const fadeT = (t - 0.85) / 0.15;
        blurActiveMs = Math.max(0, (1 - fadeT) * 300);
      }
      
      if (t >= 1) {
        // Clean up old model
        if (oldModel) {
          scene.remove(oldModel);
          disposeObject(oldModel);
          oldModel = null;
        }
        if (oldGround) {
          scene.remove(oldGround);
          oldGround.geometry.dispose();
          oldGround.material.dispose();
          oldGround = null;
        }
        
        // Clean up old background
        if (bgPlane && bgPlaneNext) {
          camera.remove(bgPlane);
          bgPlane.geometry.dispose();
          bgPlane.material.dispose();
          bgPlane = bgPlaneNext;
          bgPlaneNext = null;
        }
        
        // Reset new model materials
        model.traverse((obj) => {
          if (obj.isMesh && obj.material) {
            obj.material.transparent = false;
            obj.material.opacity = 1;
          }
        });
        
        isTransitioning = false;
        blurActiveMs = 0;
        buildComposer(0.98);
        bgBaseX = 0;
        bgBaseY = 0;
        bgBaseRotation = 0;
        bgBaseScale = 1;
      }
    }
  }

  // Apply background parallax, rotation, and scale from base and hover (camera space)
  // Note: During transitions, position.x is controlled by the transition animation
  if (bgPlane) {
    if (!isTransitioning) {
      bgPlane.position.x = bgBaseX + hoverNdcX * BG_HOVER_X;
    }
    bgPlane.position.y = bgBaseY + hoverNdcY * BG_HOVER_Y;
    bgPlane.rotation.z = bgBaseRotation;
    
    // Apply scale for zoom effect
    const distance = Math.abs(bgPlane.position.z);
    const fovRad = THREE.MathUtils.degToRad(camera.fov);
    const height = 2 * Math.tan(fovRad / 2) * distance;
    const width = height * camera.aspect;
    const cover = 1.06;
    bgPlane.scale.set(width * cover * bgBaseScale, height * cover * bgBaseScale, 1);
  }
  
  // Also update the next background plane during transitions
  if (bgPlaneNext && isTransitioning) {
    bgPlaneNext.position.y = bgBaseY + hoverNdcY * BG_HOVER_Y;
    bgPlaneNext.rotation.z = bgBaseRotation;
    
    const distance = Math.abs(bgPlaneNext.position.z);
    const fovRad = THREE.MathUtils.degToRad(camera.fov);
    const height = 2 * Math.tan(fovRad / 2) * distance;
    const width = height * camera.aspect;
    const cover = 1.06;
    bgPlaneNext.scale.set(width * cover * bgBaseScale, height * cover * bgBaseScale, 1);
  }

  // Render: use composer only while blur is active, else render normally
  if (blurActiveMs > 0) {
    blurActiveMs -= Math.min(16, blurActiveMs);
    composer.render();
  } else {
    renderer.render(scene, camera);
  }
}

animate();
