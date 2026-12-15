import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { configureApp } from "./app.setup";
import { ENV } from "./config/env.config";
import { setupSwagger } from "./swagger.setup";

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  configureApp(app);

  const swaggerEnabled =
    ENV.nodeEnv !== "production" || process.env.SWAGGER_ENABLED === "true";
  if (swaggerEnabled) {
    setupSwagger(app);
  }

  await app.listen(ENV.port);
  console.log(`PulseShelf NestJS API running on http://localhost:${ENV.port}/api`);
  if (swaggerEnabled) {
    console.log(`PulseShelf Swagger UI running on http://localhost:${ENV.port}/api/docs`);
  }
}

bootstrap();
