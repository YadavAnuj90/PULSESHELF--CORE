import { applyDecorators } from "@nestjs/common";
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiUnauthorizedResponse,
} from "@nestjs/swagger";
import type { SchemaObject } from "@nestjs/swagger/dist/interfaces/open-api-spec.interface";
import type { ZodTypeAny } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

function sanitizeOpenApiNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeOpenApiNode(item));
  }
  if (!node || typeof node !== "object") {
    return node;
  }

  const raw = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(raw)) {
    if (key === "$schema" || key === "propertyNames") {
      continue;
    }

    if (key === "const") {
      out.enum = [value];
      if (out.type === undefined) {
        if (typeof value === "string") out.type = "string";
        else if (typeof value === "number") out.type = "number";
        else if (typeof value === "boolean") out.type = "boolean";
      }
      continue;
    }

    if (key === "exclusiveMinimum" && typeof value === "number") {
      out.minimum = value;
      out.exclusiveMinimum = true;
      continue;
    }

    if (key === "exclusiveMaximum" && typeof value === "number") {
      out.maximum = value;
      out.exclusiveMaximum = true;
      continue;
    }

    // OpenAPI 3.0 allows object `type: "string"` instead of JSON-Schema array `["string","null"]`
    if (key === "type" && Array.isArray(value)) {
      const nonNull = value.filter((t) => t !== "null");
      if (value.includes("null")) {
        out.nullable = true;
      }
      if (nonNull.length === 1) {
        out.type = nonNull[0];
      } else if (nonNull.length > 1) {
        out.type = nonNull[0];
      }
      continue;
    }

    out[key] = sanitizeOpenApiNode(value);
  }

  return out;
}

export function zodToOpenApi(schema: ZodTypeAny): SchemaObject {
  const jsonSchema = zodToJsonSchema(schema, {
    target: "openApi3",
    $refStrategy: "none",
    errorMessages: false,
  });
  return sanitizeOpenApiNode(jsonSchema) as SchemaObject;
}

export function ApiZodBody(
  schema: ZodTypeAny,
  options?: {
    description?: string;
    required?: boolean;
    example?: Record<string, unknown>;
  },
) {
  const openApiSchema = zodToOpenApi(schema);
  if (options?.example !== undefined) {
    openApiSchema.example = options.example;
  }
  return ApiBody({
    schema: openApiSchema,
    description: options?.description,
    required: options?.required ?? true,
  });
}

export function ApiMultipartBody(options: {
  description?: string;
  fileField?: string;
  fileRequired?: boolean;
  fileDescription?: string;
  properties?: Record<string, SchemaObject>;
  required?: string[];
}) {
  const fileField = options.fileField ?? "file";
  const requiredFields = [...(options.required ?? [])];
  if (options.fileRequired && !requiredFields.includes(fileField)) {
    requiredFields.unshift(fileField);
  }

  const schema: SchemaObject = {
    type: "object",
    properties: {
      [fileField]: {
        type: "string",
        format: "binary",
        description: options.fileDescription ?? "File upload payload",
      },
      ...(options.properties ?? {}),
    },
    ...(requiredFields.length > 0 ? { required: requiredFields } : {}),
  };

  return applyDecorators(
    ApiConsumes("multipart/form-data"),
    ApiBody({
      description: options.description,
      required: true,
      schema,
    }),
  );
}

export function ApiAuthSecurity() {
  return applyDecorators(
    ApiBearerAuth("bearer"),
    ApiCookieAuth("cookieAuth"),
    ApiUnauthorizedResponse({
      description: "Missing, expired, or revoked JWT/session cookie.",
    }),
    ApiForbiddenResponse({
      description: "Role, department access profile, or subscription check denied access.",
    }),
  );
}

export function ApiValidationError() {
  return ApiBadRequestResponse({
    description: "Validation failed or malformed request payload (`fieldErrors` map returned).",
  });
}
