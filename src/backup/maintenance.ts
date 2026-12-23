import type { NextFunction, Request, Response } from 'express';

/** On while a restore or wipeout replaces the data, so nobody's change slips in between and is lost. */
export const maintenance = { active: false };

const ALLOWED = ['/health', '/backups/progress/', '/admin/backups/job/'];

export function maintenanceGate(req: Request, res: Response, next: NextFunction) {
  if (!maintenance.active || ALLOWED.some((p) => req.path.startsWith(p))) return next();
  res.setHeader('Retry-After', '30');
  res.status(503).json({ statusCode: 503, message: 'The data is being replaced right now. Try again in a few minutes.' });
}
