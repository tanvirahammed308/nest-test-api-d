
import { ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { CorsOptions } from "cors";

import { AppModule } from "./app.module.js";

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    rawBody: true,
  });

  // Get allowed frontend origins from environment variables
  const allowedOrigins = (
    process.env.FRONTEND_URLS ?? "http://localhost:3000"
  )
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  // CORS configuration
  const corsOptions: CorsOptions = {
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },

    methods: [
      "GET",
      "HEAD",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS",
    ],

    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "stripe-signature",
    ],

    credentials: true,
    optionsSuccessStatus: 204,
  };

  app.enableCors(corsOptions);

  // Global API prefix
  app.setGlobalPrefix("api");

  // Global validation
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
    }),
  );

  await app.listen(process.env.PORT ?? 3000);
}

bootstrap();
