// The stages of the joint test, as manifest.stage names them.
//
// Stage 1: the owner's stand-in signs. Stages 2 and 3: a remote signer
// (RelicTek) signs, and its chain exports take the place of the stand-in's
// counters. What stages 2 and 3 share asks isRemoteStage; what is new in stage
// 3 compares with "3".
const REMOTE_STAGES = new Set(["2", "3"]);
export const isRemoteStage = (stage) => REMOTE_STAGES.has(String(stage));
