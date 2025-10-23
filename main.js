import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';

// Scene root
const scene = new THREE.Scene();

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
document.body.appendChild(renderer.domElement);

// Camera: perspective with dynamic aspect
const camera = new THREE.PerspectiveCamera(80, window.innerWidth / window.innerHeight, 0.1, 2000);
scene.add(camera);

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
});

// Hover interactions: compute normalized device coords relative to canvas
renderer.domElement.addEventListener('mouseenter', () => { isHovering = true; });
renderer.domElement.addEventListener('mouseleave', () => { isHovering = false; });
renderer.domElement.addEventListener('mousemove', (event) => {
  lastPointerMoveMs = performance.now();
  const rect = renderer.domElement.getBoundingClientRect();
  const x = (event.clientX - rect.left) / rect.width;  // 0..1
  const y = (event.clientY - rect.top) / rect.height;  // 0..1

  const ndcX = (x - 0.5) * 2; // -1..1 (left/right)
  const ndcY = (y - 0.5) * 2; // -1..1 (up/down)

  // Map mouse to yaw/pitch offsets (tune multipliers for feel)
  targetRotY = ndcX * 0.5;     // yaw
  targetRotX = -ndcY * 0.35;   // pitch
});

// Load the GLB and prepare scale, orientation, shadows, and view
const loader = new GLTFLoader();
loader.load(
  './BlendModel/car.glb',
  (gltf) => {
    model = gltf.scene;
    model.traverse((obj) => {
      if (obj.isMesh) {
        obj.castShadow = true;
        obj.receiveShadow = true;
        if (obj.material && 'envMapIntensity' in obj.material) {
          obj.material.envMapIntensity = 1.15; // reflection strength
        }
      }
    });

    // Make the car bigger before fitting camera
    const scaleFactor = 1.35;
    model.scale.setScalar(scaleFactor);

    scene.add(model);
    fitCameraToObject(model);

    // Lower the car slightly so it sits visually lower on screen
    model.updateMatrixWorld(true);
    const bbox = new THREE.Box3().setFromObject(model);
    const size = bbox.getSize(new THREE.Vector3());
    currentYOffset = size.y * 0.08;
    model.position.y -= currentYOffset;

    // Default view: front-left three-quarter (yaw) and slight nose-up (pitch)
    baseRotY = -Math.PI / 3;   // turn left to show front-left
    baseRotX = -0.28;          // stronger nose-up: front up, rear down
    model.rotation.y = baseRotY;
    model.rotation.x = baseRotX;

    // Aim the key light at the model's center
    dirLight.target.position.set(0, -currentYOffset, 0);
    scene.add(dirLight.target);

    // Transparent ground for contact shadows over CSS background
    const groundY = bbox.min.y + 0.01; // just under the lowest point
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(100, 100),
      new THREE.ShadowMaterial({ opacity: 0.5 })
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = groundY;
    ground.receiveShadow = true;
    scene.add(ground);

    // Look slightly above model center so car appears lower in frame
    const viewDownshift = size.y * 1;
    camera.lookAt(0, -currentYOffset + viewDownshift, 0);
  },
  undefined,
  (error) => {
    console.error('Failed to load GLB:', error);
  }
);

// Animation: ease towards base + hover offsets, with pitch clamped; auto yaw when idle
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
    if (isIdle) {
      idleYawAngle += IDLE_YAW_SPEED_RAD * deltaSec; // accumulate yaw
      if (idleYawAngle > Math.PI * 2) idleYawAngle -= Math.PI * 2; // wrap
    } else if (idleYawAngle !== 0) {
      // Preserve current orientation when resuming interaction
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
    if (!isHovering) {
      targetRotX *= 0.9;
      targetRotY *= 0.9;
    }
  }

  renderer.render(scene, camera);
}

animate();
