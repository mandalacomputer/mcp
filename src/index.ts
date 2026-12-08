/**
 * The library face of this package, for embedding the server rather than
 * spawning it — a host application that already knows who the user is can build
 * a server on their key without going through the CLI.
 */
export {
  Api,
  type ApiOptions,
  DEFAULT_BASE_URL,
  MODEL_KEY_HEADER,
  SERVICE_HEADER,
} from './api.js';
export {
  APIError,
  type APIErrorMetadata,
  AuthenticationError,
  CancelledError,
  ConflictError,
  ConnectivityError,
  ConnectivityInterruptedError,
  CreateOnlyConflictError,
  clipboardWriteBusy,
  FileExistsError,
  GatewayTimeoutError,
  isTransient,
  MandalaError,
  MethodNotAllowedError,
  MoveRequiredError,
  NotFoundError,
  OriginResponseError,
  OriginTLSError,
  OriginUnreachableError,
  PermissionDeniedError,
  PlanLimitError,
  RangeNotSatisfiableError,
  RateLimitError,
  type ReasonKind,
  RedirectError,
  reasonKind,
  suspendNotStarted,
  UnavailableError,
} from './errors.js';
export { bearerChallenge, type HttpConfig, runHttp } from './http.js';
export type { Secret, SecretLimits, SecretList, SecretStore } from './secret-store.js';
export { createServer, SERVER_NAME, SERVER_VERSION, type ServerConfig } from './server.js';
export { Session, type SessionConfig } from './session.js';
export { runStdio, type StdioConfig } from './stdio.js';
export type { ToolOptions } from './tools/types.js';
