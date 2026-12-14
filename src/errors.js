// AppError + ERR catalogue — see plan-impl.md §4
export class AppError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}

export const ERR = Object.freeze({
  INVALID_INPUT:       { status: 400, message: 'Invalid input.' },
  FORBIDDEN:           { status: 403, message: 'Only the host can do that.' },
  HOST_NOT_ALLOWED:    { status: 403, message: 'Hosting is only available from approved addresses.' },
  NOT_FOUND:           { status: 404, message: 'Session not found. Check the code.' },
  NAME_TAKEN:          { status: 409, message: 'That name is already taken in this session.' },
  ALREADY_DRAWN:       { status: 409, message: 'The draw has already happened.' },
  SESSION_FULL:        { status: 409, message: 'This session is full.' },
  TOO_FEW:             { status: 409, message: 'At least 3 participants are needed to draw.' },
  CANNOT_REMOVE_HOST:  { status: 409, message: 'The host cannot be removed.' },
  UNKNOWN_PARTICIPANT: { status: 404, message: 'No such participant.' },
  UNKNOWN_BANNER:      { status: 400, message: 'That banner is not available.' },
  WRONG_STAGE:         { status: 409, message: 'That is not possible at this stage of the session.' },
  GIFTS_MISSING:       { status: 409, message: 'Every participant needs a gift before the presents can be opened.' },
  NOT_ALL_OPENED:      { status: 409, message: 'Open every gift before delivering them.' },
  UNKNOWN_GIFT:        { status: 404, message: 'No such gift.' },
  NOT_DELIVERED:       { status: 409, message: 'Gifts have not been delivered yet.' },
  IMAGE_TOO_LARGE:     { status: 413, message: 'That photo is too large. Photos can be up to 5 MB.' },
  UNSUPPORTED_IMAGE:   { status: 415, message: 'Photos must be PNG, JPEG or WebP.' },
  GIFT_EMPTY:          { status: 400, message: 'Write something or add a photo.' },
  SESSION_LIMIT:       { status: 503, message: 'Too many active sessions. Try again later.' },
});

export const fail = (key, message) => { throw new AppError(key, message ?? ERR[key].message, ERR[key].status); };
