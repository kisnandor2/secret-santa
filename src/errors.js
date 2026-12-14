// AppError + ERR catalogue — see plan-impl.md §4
export class AppError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}

export const ERR = Object.freeze({
  INVALID_INPUT:      { status: 400, message: 'Invalid input.' },
  UNKNOWN_BANNER:     { status: 400, message: 'That banner is not available.' },
  FORBIDDEN:          { status: 403, message: 'Only the host can do that.' },
  NOT_PARTICIPANT:    { status: 403, message: 'Only participants can do that.' },
  NOT_FOUND:          { status: 404, message: 'Session not found. Check the code.' },
  UNKNOWN_PARTICIPANT:{ status: 404, message: 'No such participant.' },
  NAME_TAKEN:         { status: 409, message: 'That name is already taken in this session.' },
  EMAIL_TAKEN:        { status: 409, message: 'That email address is already on the guest list.' },
  ALREADY_DRAWN:      { status: 409, message: 'The draw has already happened.' },
  WRONG_STAGE:        { status: 409, message: 'That is not possible at this stage of the event.' },
  FUN_FACT_LOCKED:    { status: 409, message: 'Fun facts can no longer be changed after the draw.' },
  SESSION_FULL:       { status: 409, message: 'This session is full.' },
  TOO_FEW:            { status: 409, message: 'At least 3 participants are needed to draw.' },
  CANNOT_REMOVE_HOST: { status: 409, message: 'The host cannot be removed.' },
  SESSION_LIMIT:      { status: 503, message: 'Too many active sessions. Try again later.' },
});

export const fail = (key, message) => { throw new AppError(key, message ?? ERR[key].message, ERR[key].status); };
