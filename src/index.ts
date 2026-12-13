/**
 * Importante: NO conectamos a la BD en el top-level (`await initDb()`),
 * porque si Supabase no es resoluble (ENOTFOUND) la Function crashea y
 * ni siquiera responde el preflight CORS (OPTIONS). Conexión lazy + cache.
 */
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import { closeDb, initDb } from './db/index.js';
import { errorHandler, notFoundHandler } from './middlewares/error-handler.middleware.js';
import userRouter from './routes/user.routes.js';
import productRouter from './routes/product.routes.js';
import { requireAdmin, requireAuth } from './middlewares/auth.middleware.js';
import categoryRouter from './routes/category.routes.js';
import inventoryMovementRouter from './routes/inventory-movement.routes.js';
import reportRouter from './routes/report.routes.js';
import cashRegisterRouter from './routes/cash-register.routes.js';
import supplierRouter from './routes/supplier.routes.js';
import storeUserRouter from './routes/store-user.routes.js';
import roomTypeRouter from './routes/room-type.routes.js';
import roomRouter from './routes/room.routes.js';
import storeRouter from './routes/store.routes.js';
import guestRouter from './routes/guest.routes.js';
import stayRouter from './routes/stay.routes.js';
import expenseCategoryRouter from './routes/expense-category.routes.js';
import expenseRouter from './routes/expense.routes.js';
import { setupSwagger } from './config/swagger.js';
import { env } from './config.js';

const app = express();

// Traefik sits in front: without this every client looks like the same IP to the rate limiter.
app.set('trust proxy', 1);

const corsOptions: cors.CorsOptions = {
  // In production the frontend shares the API's domain, so no other origin is allowed.
  origin: env.NODE_ENV === "production" ? false : ["http://localhost:3000", "http://localhost:4200"],
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true,
};

app.use(cors(corsOptions));
// Express 5 no acepta `*` como path en route matching.
// El middleware `cors()` ya responde preflights por defecto.
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

let dbInitPromise: Promise<void> | undefined;
function ensureDb() {
  if (!dbInitPromise) {
    dbInitPromise = initDb().catch(err => {
      dbInitPromise = undefined;
      throw err;
    });
  }
  return dbInitPromise;
}

// Evita que el preflight CORS dependa de la BD.
app.use(async (req, res, next) => {
  if (req.method === "OPTIONS") return next();
  try {
    await ensureDb();
    return next();
  } catch (err) {
    console.error("Error connecting to database", err);
    // Respuesta JSON consistente (y con CORS, porque el middleware cors ya corrió)
    return res.status(503).json({ success: false, error: { code: 'DB_ERROR', message: 'Base de datos no disponible' } });
  }
});

if (env.NODE_ENV !== "production") {
  setupSwagger(app);
}

app.get('/health', (req, res) => {
  res.json({ message: "Server working" });
});

// Reachable from outside (only /api is routed to this app) and checks the database too.
app.get('/api/health', async (req, res) => {
  try {
    await initDb();
    res.json({ message: "Server working" });
  } catch {
    res.status(503).json({ success: false, error: { code: 'DB_ERROR', message: 'Base de datos no disponible' } });
  }
});

app.use("/api/auth", userRouter);
app.use("/api/product", requireAuth, productRouter);
app.use("/api/category", requireAuth, categoryRouter);
app.use("/api/inventory-movement", requireAuth, inventoryMovementRouter);
app.use("/api/cash-register", requireAuth, cashRegisterRouter);
app.use('/api/supplier', requireAuth, requireAdmin, supplierRouter);
app.use('/api/store-user', requireAuth, requireAdmin, storeUserRouter);
app.use("/api/report", requireAuth, requireAdmin, reportRouter);
app.use('/api/room-type', requireAuth, roomTypeRouter);
app.use('/api/room', requireAuth, roomRouter);
app.use('/api/store', requireAuth, storeRouter);
app.use('/api/guest', requireAuth, guestRouter);
app.use('/api/stay', requireAuth, stayRouter);
app.use('/api/expense-category', requireAuth, requireAdmin, expenseCategoryRouter);
app.use('/api/expense', requireAuth, requireAdmin, expenseRouter);

app.use(notFoundHandler);
app.use(errorHandler);

const PORT = env.PORT || 3000;

const server = app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
})

// A deploy sends SIGTERM: finish the requests in flight, then release the database.
function shutdown() {
  server.close(() => {
    closeDb().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 8000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
