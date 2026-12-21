import 'dotenv/config';
import express, { type Express, type Request, type Response } from 'express';

const app: Express = express();

const PORT: number = Number(process.env.PORT) || 5000;
const HOST: string = process.env.HOST || '0.0.0.0';

app.use(express.json());

app.get('/', (req: Request, res: Response) => {
  res.send('Hello World!');
});

app.listen(PORT, HOST, () => {
  // Log non-sensitive startup info only — never log secrets.
  console.log(`KrishiHaat backend listening on http://${HOST}:${PORT} [${process.env.NODE_ENV ?? 'development'}]`);
});
