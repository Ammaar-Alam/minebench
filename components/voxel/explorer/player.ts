import * as THREE from "three";
import { PointerLockControls } from "three/examples/jsm/controls/PointerLockControls.js";
import {
  adjustExplorerNoclipSpeedMultiplier,
  moveExplorerPlayerAxis,
  setExplorerMoveDirection,
  type ExplorerCollisionWorld,
} from "@/components/voxel/explorer/collision";
import {
  setExplorerViewBob,
  type ExplorerViewBobTransform,
} from "@/components/voxel/explorer/viewBob";

const WALK_SPEED = 4.3;
const RUN_SPEED = 7.5;
const FLY_SPEED = 14;
const FLY_RUN_SPEED = 28;
const GRAVITY = 36;
const JUMP_VELOCITY = Math.sqrt(GRAVITY * 2 * 1.25);
const MAX_FALL_SPEED = 78.4;
const WATER_SPEED_MULTIPLIER = 0.8;
const WATER_ASCENT_SPEED = 3.5;
const WATER_SINK_SPEED = 1;
const VIEW_BOB_DISTANCE_SCALE = 0.6;
const VIEW_BOB_WALK_AMOUNT = 0.065;
const VIEW_BOB_RUN_AMOUNT = 0.088;
const MAX_PHYSICS_STEP_SECONDS = 1 / 60;
const WORLD_STREAM_UPDATE_DISTANCE = 24;

function hasKey(keys: Set<string>, left: string, right?: string): boolean {
  return keys.has(left) || Boolean(right && keys.has(right));
}

export function createExplorerPlayer(
  camera: THREE.PerspectiveCamera,
  domElement: HTMLElement,
  signal: AbortSignal,
  on: {
    lock: () => void;
    unlock: () => void;
    noclip: (enabled: boolean) => void;
    toggleFog: () => void;
    toggleNight: () => void;
    streamError: (error: unknown) => void;
  },
) {
  let collisionWorld: ExplorerCollisionWorld | null = null;
  let isNoclip = true;
  let noclipSpeedMultiplier = 1;
  let verticalVelocity = 0;
  let grounded = false;
  let bobWalking = false;
  let bobRunning = false;
  let bobDistance = 0;
  let bobBlend = 0;
  let streaming = false;
  const lastWorldStreamPosition = new THREE.Vector3(Number.POSITIVE_INFINITY, 0, 0);
  const keys = new Set<string>();
  const forward = new THREE.Vector3();
  const right = new THREE.Vector3();
  const movement = new THREE.Vector3();
  const bobUp = new THREE.Vector3();
  const baseQuaternion = new THREE.Quaternion();
  const viewBob: ExplorerViewBobTransform = { x: 0, y: 0, roll: 0, pitch: 0 };

  const controls = new PointerLockControls(camera, domElement);
  controls.pointerSpeed = 0.9;
  const clearKeys = () => keys.clear();
  const onLock = () => {
    clearKeys();
    // load the surroundings again after a failed download
    lastWorldStreamPosition.set(Number.POSITIVE_INFINITY, 0, 0);
    on.lock();
  };
  const onUnlock = () => {
    clearKeys();
    on.unlock();
  };
  controls.addEventListener("lock", onLock);
  controls.addEventListener("unlock", onUnlock);

  const onKeyDown = (event: KeyboardEvent) => {
    if (!controls.isLocked) return;
    if (
      event.code === "KeyW" || event.code === "KeyA" || event.code === "KeyS" ||
      event.code === "KeyD" || event.code === "Space" ||
      event.code === "ShiftLeft" || event.code === "ShiftRight" ||
      event.code === "ControlLeft" || event.code === "ControlRight" ||
      event.code === "KeyF" || event.code === "KeyT" || event.code === "KeyG"
    ) {
      event.preventDefault();
    }
    keys.add(event.code);
    if (event.code === "KeyF" && !event.repeat) {
      isNoclip = !isNoclip;
      verticalVelocity = 0;
      grounded = false;
      lastWorldStreamPosition.set(Number.POSITIVE_INFINITY, 0, 0);
      on.noclip(isNoclip);
    }
    if (event.code === "KeyT" && !event.repeat) {
      on.toggleNight();
    }
    if (event.code === "KeyG" && !event.repeat) {
      on.toggleFog();
    }
  };
  const onKeyUp = (event: KeyboardEvent) => keys.delete(event.code);
  const onWheel = (event: WheelEvent) => {
    if (!controls.isLocked || event.deltaY === 0) return;
    event.preventDefault();
    if (!isNoclip) return;
    noclipSpeedMultiplier = adjustExplorerNoclipSpeedMultiplier(
      noclipSpeedMultiplier,
      event.deltaY,
    );
  };
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("keyup", onKeyUp);
  document.addEventListener("wheel", onWheel, { passive: false });
  window.addEventListener("blur", clearKeys);

  const spawn = async (world: ExplorerCollisionWorld) => {
    collisionWorld = world;
    if (!world.updateActiveCamera) {
      camera.position.set(0, world.height + 8, 0);
      camera.lookAt(0, Math.max(0, world.height - 4), -12);
      return;
    }
    const { x, y, z } = world.spawnPosition;
    camera.position.set(x, y, z);
    camera.lookAt(x, Math.max(0, y - 4), z - 12);
    await world.updateActiveCamera(camera.position);
  };
  const streamWorld = () => {
    if (isNoclip || streaming || !collisionWorld?.updateActiveCamera) return;
    if (lastWorldStreamPosition.distanceToSquared(camera.position) < WORLD_STREAM_UPDATE_DISTANCE ** 2) return;
    lastWorldStreamPosition.copy(camera.position);
    streaming = true;
    void collisionWorld.updateActiveCamera(camera.position)
      .catch((error: unknown) => {
        if (signal.aborted) return;
        controls.unlock();
        on.streamError(error);
      })
      .finally(() => {
        streaming = false;
      });
  };
  const move = (seconds: number) => {
    if (!controls.isLocked || !collisionWorld) {
      bobWalking = false;
      return;
    }

    controls.getDirection(forward);
    right.set(1, 0, 0).applyQuaternion(camera.quaternion).normalize();
    if (!isNoclip) {
      forward.y = 0;
      if (forward.lengthSq() < 1e-8) forward.set(0, 0, -1);
      else forward.normalize();
    }
    setExplorerMoveDirection(
      movement,
      forward,
      right,
      Number(keys.has("KeyW")) - Number(keys.has("KeyS")),
      Number(keys.has("KeyD")) - Number(keys.has("KeyA")),
      isNoclip
        ? Number(keys.has("Space")) - Number(hasKey(keys, "ControlLeft", "ControlRight"))
        : 0,
    );

    const running = hasKey(keys, "ShiftLeft", "ShiftRight");
    if (isNoclip) {
      camera.position.addScaledVector(
        movement,
        (running ? FLY_RUN_SPEED : FLY_SPEED) * noclipSpeedMultiplier * seconds,
      );
      bobWalking = false;
      return;
    }

    const startX = camera.position.x;
    const startZ = camera.position.z;
    const stepCount = Math.max(1, Math.ceil(seconds / MAX_PHYSICS_STEP_SECONDS));
    const stepSeconds = seconds / stepCount;
    for (let step = 0; step < stepCount; step += 1) {
      let inWater = collisionWorld.isInWater(camera.position);
      const waterMultiplier = inWater
        ? WATER_SPEED_MULTIPLIER
        : 1;
      const speed = (running ? RUN_SPEED : WALK_SPEED) * waterMultiplier;
      moveExplorerPlayerAxis(collisionWorld, camera.position, "x", movement.x * speed * stepSeconds);
      moveExplorerPlayerAxis(collisionWorld, camera.position, "z", movement.z * speed * stepSeconds);

      inWater = collisionWorld.isInWater(camera.position);
      if (inWater) {
        verticalVelocity = keys.has("Space") ? WATER_ASCENT_SPEED : -WATER_SINK_SPEED;
        grounded = false;
      } else {
        if (keys.has("Space") && grounded) {
          verticalVelocity = JUMP_VELOCITY;
          grounded = false;
        }
        verticalVelocity = Math.max(
          verticalVelocity - GRAVITY * stepSeconds,
          -MAX_FALL_SPEED,
        );
      }
      const verticalCollision = moveExplorerPlayerAxis(
        collisionWorld,
        camera.position,
        "y",
        verticalVelocity * stepSeconds,
      );
      grounded = verticalCollision && verticalVelocity < 0;
      if (verticalCollision) verticalVelocity = 0;
    }
    const traveled = Math.hypot(camera.position.x - startX, camera.position.z - startZ);
    bobWalking = grounded && traveled > 1e-6 && !collisionWorld.isInWater(camera.position);
    bobRunning = running;
    if (bobWalking) bobDistance += traveled * VIEW_BOB_DISTANCE_SCALE;
  };
  const update = (seconds: number) => {
    move(seconds);
    streamWorld();
  };
  const withViewBob = (seconds: number, reducedMotion: boolean, draw: () => void) => {
    bobBlend = reducedMotion
      ? 0
      : THREE.MathUtils.damp(
          bobBlend,
          bobWalking ? (bobRunning ? VIEW_BOB_RUN_AMOUNT : VIEW_BOB_WALK_AMOUNT) : 0,
          14,
          seconds,
        );
    setExplorerViewBob(viewBob, bobDistance, bobBlend);
    baseQuaternion.copy(camera.quaternion);
    bobUp.set(0, 1, 0).applyQuaternion(baseQuaternion);
    camera.position.addScaledVector(right, viewBob.x);
    camera.position.addScaledVector(bobUp, viewBob.y);
    camera.rotateZ(viewBob.roll);
    camera.rotateX(viewBob.pitch);
    try {
      draw();
    } finally {
      camera.quaternion.copy(baseQuaternion);
      camera.position.addScaledVector(bobUp, -viewBob.y);
      camera.position.addScaledVector(right, -viewBob.x);
    }
  };
  const enter = () => {
    if (!controls.isLocked) controls.lock();
  };
  const dispose = () => {
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("keyup", onKeyUp);
    document.removeEventListener("wheel", onWheel);
    window.removeEventListener("blur", clearKeys);
    controls.removeEventListener("lock", onLock);
    controls.removeEventListener("unlock", onUnlock);
    if (controls.isLocked) controls.unlock();
    controls.dispose();
  };

  return { enter, spawn, update, withViewBob, dispose };
}
