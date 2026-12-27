import { Type, type Static } from "typebox";
import { readbackLimits } from "@everything/conversation-contracts/readback";
import { voiceIdPattern } from "../model/readback.js";

const strict = { additionalProperties: false };
const id = Type.String({ format: "uuid" });
const provider = Type.Union([Type.Literal("grok"), Type.Literal("xai")]);
const selection = {
  provider,
  voiceId: Type.String({
    pattern: voiceIdPattern,
    maxLength: readbackLimits.voiceId,
  }),
};
const setting = { ...selection, rewriteActions: Type.Boolean() };
const message = {
  messageId: id,
  revision: id,
  part: Type.Integer({ minimum: 0, maximum: readbackLimits.parts - 1 }),
};

/** Reject caller text, connection overrides, arbitrary URLs and ambiguous chat scopes. */
export const noReadbackQuery = Type.Object({}, strict);
export const voiceParams = Type.Object({ provider }, strict);
export type VoiceParams = Static<typeof voiceParams>;
export const previewBody = Type.Object(selection, strict);
export type PreviewBody = Static<typeof previewBody>;
export const settingBody = Type.Object(
  {
    revision: Type.Union([id, Type.Null()]),
    voice: Type.Union([Type.Object(setting, strict), Type.Null()]),
  },
  strict,
);
export type SettingBody = Static<typeof settingBody>;
export const readbackBody = Type.Union([
  Type.Object({ ...message, agentId: id }, strict),
  Type.Object({ ...message, channelId: id }, strict),
]);
export type ReadbackBody = Static<typeof readbackBody>;

/** The channel revision and every configured member's voice revision are pinned together. */
const pinnedVoice = Type.Object({ agentId: id, revision: id }, strict);
export const listeningBody = Type.Union([
  pinnedVoice,
  Type.Object(
    {
      channelId: id,
      revision: id,
      voices: Type.Array(pinnedVoice, { minItems: 1 }),
    },
    strict,
  ),
]);
export type ListeningBody = Static<typeof listeningBody>;
export const listeningParams = Type.Object({ id }, strict);
export type ListeningParams = Static<typeof listeningParams>;

/** Explicitly project public display fields only. */
export const settingsResponse = Type.Object({
  settings: Type.Array(
    Type.Object({
      ...setting,
      agentId: id,
      revision: id,
      voiceName: Type.String(),
    }),
  ),
});
export const voicesResponse = Type.Object({
  voices: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      language: Type.Union([Type.String(), Type.Null()]),
    }),
    { maxItems: readbackLimits.voices },
  ),
});
