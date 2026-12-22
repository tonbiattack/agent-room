/**
 * Public surface of the DSH session bridge (Issue #2).
 */
export {
  SessionBridge,
  looksLikeSkillSource,
  prepareOutboundText,
  type Approver,
  type ApprovalRequest,
  type BridgeIdentity,
  type BridgeLimits,
  type BridgeOptions,
  type BridgeStopReason,
  type IncomingMessage,
  type JoinConfirmation,
  type JoinPreview,
  type PollOutcome,
  type SendOutcome,
  type SendRequest,
  type SessionPort,
} from './bridge.js';
export {
  EndpointNotAllowedError,
  EndpointNotConfiguredError,
  PUBLIC_ROOM_ENDPOINT,
  PublicEndpointNotConfirmedError,
  isLoopbackHost,
  isPublicRoomEndpoint,
  normalizeEndpoint,
  parseAllowedEndpoints,
  resolveEndpointPolicy,
  type EndpointPolicy,
  type ResolvedEndpoint,
} from './endpoint.js';
export {
  RoomRestError,
  buildParticipant,
  createRestRoomClient,
  type RestRoomClient,
  type RestRoomOptions,
} from './rest.js';
export {
  DshRuntimeClient,
  buildRoomPrompt,
  createDshSession,
  type DshPromptResult,
  type DshSessionHandle,
  type DshSessionOptions,
} from './session.js';
