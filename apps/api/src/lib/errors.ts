import type { ApiErrorBody, ApiErrorCode } from '@app/shared';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

/**
 * An error we throw on purpose. `app.onError` turns it into the standard
 * `{ error: { code, message, fields? } }` JSON body with the given status.
 * Anything else that is thrown becomes a generic 500.
 */
export class AppError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: ApiErrorCode;
  readonly fields: Record<string, string> | undefined;

  constructor(
    status: ContentfulStatusCode,
    code: ApiErrorCode,
    message: string,
    fields?: Record<string, string>,
  ) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.fields = fields;
  }

  toBody(): ApiErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.fields ? { fields: this.fields } : {}),
      },
    };
  }
}

export function validationError(
  fields: Record<string, string>,
  message = 'The request contains invalid values.',
): AppError {
  return new AppError(400, 'VALIDATION_ERROR', message, fields);
}

export function notFound(message: string): AppError {
  return new AppError(404, 'NOT_FOUND', message);
}

export function sessionNotFound(id: string): AppError {
  return new AppError(404, 'SESSION_NOT_FOUND', `No session ${id}. It may have been deleted.`);
}

export function promptNotFound(id: string): AppError {
  return new AppError(
    404,
    'PROMPT_NOT_FOUND',
    `No open prompt ${id}. It was already answered, declined or timed out.`,
  );
}

export function unauthorized(): AppError {
  return new AppError(401, 'UNAUTHORIZED', 'Send Authorization: Bearer <API_TOKEN>.');
}

export function forbiddenOrigin(origin: string): AppError {
  return new AppError(
    403,
    'FORBIDDEN_ORIGIN',
    `The origin ${origin} is not allowed to call the MCP endpoint.`,
  );
}

export function payloadTooLarge(maxBytes: number): AppError {
  return new AppError(413, 'PAYLOAD_TOO_LARGE', `Request body must be at most ${maxBytes} bytes.`);
}

export function tooManyActive(active: number): AppError {
  return new AppError(
    429,
    'TOO_MANY_ACTIVE',
    `${active} sessions are already running or waiting (MAX_ACTIVE_SESSIONS). Answer, stop or wait for one.`,
  );
}

export function tooManyStreams(max: number): AppError {
  return new AppError(
    429,
    'TOO_MANY_STREAMS',
    `${max} live streams are already open. Close another tab or device and retry.`,
  );
}
