import { API } from "../contracts/api";
import type { Upload, UploadKind } from "../contracts/types";
import { request, requestBlob } from "./client";
import { blobSha256 } from "./sha256";

export interface CreateUploadInput {
  owner_id: string;
  kind: UploadKind;
  file_name: string;
  mime_type: string | null;
  size_bytes: number;
  sha256: string;
  job_id?: string | null;
  session_id?: string | null;
}

export function createUpload(input: CreateUploadInput): Promise<Upload> {
  return request<Upload>(API.uploads, { json: input });
}

export function uploadChunk(
  fileId: string,
  chunkIndex: number,
  chunk: Blob,
): Promise<Upload> {
  return request<Upload>(
    `${API.uploadChunks(encodeURIComponent(fileId))}?chunk_index=${chunkIndex}`,
    { raw: chunk, contentType: "application/octet-stream" },
  );
}

export function completeUpload(fileId: string): Promise<Upload> {
  return request<Upload>(API.uploadComplete(encodeURIComponent(fileId)), {
    method: "POST",
  });
}

/** 附件原文只对已通过 SHA-256 校验的文件开放 */
export function fetchUploadContent(fileId: string): Promise<Blob> {
  return requestBlob(API.uploadContent(encodeURIComponent(fileId)));
}

/** 失败重试一次：分块接口对同长度的重复分块幂等，重发不会写坏文件 */
async function withRetry<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch {
    return task();
  }
}

/** 按服务端登记的 chunk_size 分块上传并在最后校验 SHA-256；任一步失败都会抛出原始错误 */
export async function uploadFile(
  file: File,
  meta: { owner_id: string; kind: UploadKind },
  onProgress?: (sentBytes: number, totalBytes: number) => void,
): Promise<Upload> {
  const sha256 = await blobSha256(file);
  const created = await withRetry(() =>
    createUpload({
      owner_id: meta.owner_id,
      kind: meta.kind,
      file_name: file.name,
      mime_type: file.type.length > 0 ? file.type : null,
      size_bytes: file.size,
      sha256,
    }),
  );

  const { chunk_size: chunkSize, total_chunks: totalChunks } = created.progress;
  let sent = 0;
  for (let index = 0; index < totalChunks; index += 1) {
    const start = index * chunkSize;
    const chunk = file.slice(start, Math.min(start + chunkSize, file.size));
    await withRetry(() => uploadChunk(created.file_id, index, chunk));
    sent += chunk.size;
    onProgress?.(sent, file.size);
  }

  return withRetry(() => completeUpload(created.file_id));
}
