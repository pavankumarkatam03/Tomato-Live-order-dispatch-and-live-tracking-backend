export class AppError extends Error {
  constructor(status, code, message, details = null) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function formatErrorResponse(err, requestId) {
  if (err instanceof AppError) {
    return {
      status: err.status,
      body: {
        error: {
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
          request_id: requestId,
        },
      },
    };
  }

  return {
    status: 500,
    body: {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected internal server error occurred.',
        request_id: requestId,
      },
    },
  };
}

export const Errors = {
  badRequest: (code, message, details) => new AppError(400, code, message, details),
  unauthorized: (message = 'Authentication required', code = 'UNAUTHORIZED') =>
    new AppError(401, code, message),
  forbidden: (message = 'Insufficient permissions for this action', code = 'FORBIDDEN') =>
    new AppError(403, code, message),
  notFound: (resource = 'Resource', code = 'NOT_FOUND') =>
    new AppError(404, code, `${resource} not found`),
  conflict: (code, message, details) => new AppError(409, code, message, details),
  gone: (code, message, details) => new AppError(410, code, message, details),
  unprocessable: (code, message, details) => new AppError(422, code, message, details),
  tooManyRequests: (message = 'Rate limit exceeded', details) =>
    new AppError(429, 'RATE_LIMIT_EXCEEDED', message, details),
};
