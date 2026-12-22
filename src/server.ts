import 'dotenv/config';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import cors from 'cors';
import authRoutes from './routes/auth.js';

const app: Express = express();

const PORT: number = Number(process.env.PORT) || 5000;
const HOST: string = process.env.HOST || '0.0.0.0';
const CORS_ORIGIN: string | undefined = process.env.CORS_ORIGIN;

app.use(express.json());

// Allow the Next.js frontend origin + the Authorization header used for
// Bearer JWTs. Unconfigured → reflect the request origin (dev fallback).
app.use(
  cors({
    origin: CORS_ORIGIN || true,
    allowedHeaders: ['Content-Type', 'Authorization'],
  }),
);

app.get('/', (req: Request, res: Response) => {
  res.send('Hello World!');
});

// Auth + role endpoints (JWT-protected; see src/middleware/auth.ts).
app.use('/api/auth', authRoutes);

// JSON 404 for unknown API routes.
app.use('/api', (req: Request, res: Response) => {
  res.status(404).json({ error: 'NOT_FOUND', message: 'Endpoint not found.' });
});

// Central JSON error handler — never expose internals, secrets or
// token details to clients.
app.use(
  (err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    // Log a short message only (no request bodies, tokens or keys).
    console.error('Unhandled error:', err instanceof Error ? err.message : err);
    res.status(500).json({
      error: 'INTERNAL_ERROR',
      message: 'Something went wrong. Please try again.',
    });
  },
);

app.listen(PORT, HOST, () => {
  // Log non-sensitive startup info only — never log secrets.
  console.log(`KrishiHaat backend listening on http://${HOST}:${PORT} [${process.env.NODE_ENV ?? 'development'}]`);
});
