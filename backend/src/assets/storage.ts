import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3ServiceException } from "@aws-sdk/client-s3";
import type { ErrorRequestHandler } from "express";
import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";
import { AppError } from "../lib/errors.js";
import { s3 } from "../lib/s3.js";

export async function readAssetObject(key: string, expectedSize: bigint | null, expectedType: string) {
  const signal = AbortSignal.timeout(20_000);
  const object = await s3.send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key }), { abortSignal: signal });
  if (!object.Body || !Number.isSafeInteger(object.ContentLength) || object.ContentLength! > env.MAX_UPLOAD_BYTES ||
      (expectedSize !== null && BigInt(object.ContentLength!) !== expectedSize) || object.ContentType !== expectedType) {
    (object.Body as { destroy?: () => void } | undefined)?.destroy?.();
    throw new AppError(400, "Größe oder Inhaltstyp der Bilddatei stimmen nicht überein");
  }
  const limit = object.ContentLength!;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of object.Body as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > limit) throw new AppError(400, "Die Bilddatei ist zu groß");
    chunks.push(Buffer.from(chunk));
  }
  if (size !== limit) throw new AppError(400, "Die Bilddatei ist unvollständig");
  return Buffer.concat(chunks, size);
}

export async function freezeUpload(id: string, bytes: Buffer, mimeType: string) {
  const key = `images/${id}/original/${randomUUID()}`;
  await s3.send(new PutObjectCommand({
    Bucket: env.S3_BUCKET, Key: key, Body: bytes, ContentType: mimeType, ContentLength: bytes.byteLength,
  }), { abortSignal: AbortSignal.timeout(20_000) });
  return key;
}

export function forgetUpload(key: string) {
  return s3.send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: key }), { abortSignal: AbortSignal.timeout(3_000) })
    .catch(() => console.error("Temporary image object could not be removed"));
}

export const assetStorageErrors: ErrorRequestHandler = (error, _request, _response, next) => {
  if (!(error instanceof S3ServiceException) && !error?.$response) return next(error);
  if (error.$metadata?.httpStatusCode === 404) return next(new AppError(404, "Bilddatei nicht gefunden"));
  return next(new AppError(503, "Der Bildspeicher ist derzeit nicht verfügbar"));
};
