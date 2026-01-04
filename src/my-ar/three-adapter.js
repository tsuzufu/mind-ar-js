import * as THREE from 'three';

export function createJitterState() {
  return {
    hasPrev: false,
    prevPos: new THREE.Vector3(),
    prevQuat: new THREE.Quaternion(),
  };
}

export function applyPoseToObject3D(object3D, poseEvent, jitterState = null) {
  const stabilized = poseEvent?.stabilized ?? null;

  if (!stabilized) {
    object3D.visible = false;
    if (jitterState) jitterState.hasPrev = false;
    return { dPos: 0, dAngDeg: 0 };
  }

  object3D.visible = true;
  object3D.matrixAutoUpdate = false;
  object3D.matrix.fromArray(stabilized);

  if (!jitterState) return { dPos: 0, dAngDeg: 0 };

  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const sca = new THREE.Vector3();
  object3D.matrix.decompose(pos, quat, sca);

  let dPos = 0;
  let dAngDeg = 0;
  if (jitterState.hasPrev) {
    dPos = pos.distanceTo(jitterState.prevPos);

    const dq = quat.clone().invert().multiply(jitterState.prevQuat);
    const angle = 2 * Math.acos(Math.min(1, Math.abs(dq.w)));
    dAngDeg = angle * 180 / Math.PI;
  }

  jitterState.prevPos.copy(pos);
  jitterState.prevQuat.copy(quat);
  jitterState.hasPrev = true;

  return { dPos, dAngDeg };
}