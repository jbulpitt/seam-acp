import { GoogleAuth } from "google-auth-library";
import type { GoogleDriveUploadConfig } from "./google-drive-config.js";
import { googleDownloadError } from "./google-download-error.js";

export type DriveRequest = Parameters<GoogleAuth["request"]>[0];

/** The authenticated Drive HTTP seam; errors pass through unchanged. */
export interface DriveRequestor {
  request<T>(options: DriveRequest): Promise<{ data: T; headers: Headers }>;
}

export interface DriveUploadFile {
  data: Buffer;
  filename: string;
  mimeType: string;
}

interface UploadedFile {
  id: string;
  webViewLink?: string;
}

/** Standalone: no Chat, Discord, or turn state is involved. */
export class GoogleDriveUploader {
  private readonly client: DriveRequestor;

  constructor(
    private readonly config: GoogleDriveUploadConfig,
    client?: DriveRequestor,
  ) {
    this.client = client ?? new GoogleAuth({
      keyFilename: config.credentialsFile,
      scopes: ["https://www.googleapis.com/auth/drive"],
    });
  }

  async download(fileId: string): Promise<Buffer> {
    try {
      const { data } = await this.client.request<ArrayBuffer>({ method: "GET",
        url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
        params: { alt: "media", supportsAllDrives: "true" }, responseType: "arraybuffer", retry: false });
      return Buffer.from(data);
    } catch (error) { throw googleDownloadError(error); }
  }

  async upload(file: DriveUploadFile, readers: readonly string[] = []): Promise<string> {
    return this.uploadInto(file, this.config.folderId, readers);
  }

  async uploadForSpace(file: DriveUploadFile, space: string, resolveReaders: () => Promise<string[]>): Promise<string> {
    const room = this.config.spaceFolders?.[space];
    if (!room) return this.upload(file, await resolveReaders());

    const { data: folder } = await this.client.request<{ parents?: string[]; trashed?: boolean; mimeType: string }>({
      method: "GET", url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(room.folderId)}`,
      params: { supportsAllDrives: "true", fields: "parents,trashed,mimeType" }, retry: false,
    });
    if (folder.trashed || folder.mimeType !== "application/vnd.google-apps.folder" || !folder.parents?.includes(this.config.folderId)) {
      throw new Error(`The folder for ${space} must be a child of the configured Shared Drive upload folder`);
    }
    return this.uploadInto(file, room.folderId, [], room.permissionId);
  }

  private async uploadInto(file: DriveUploadFile, folderId: string, readers: readonly string[], spacePermissionId?: string): Promise<string> {
    const query = new URLSearchParams({
      uploadType: "resumable",
      supportsAllDrives: "true",
      fields: "id,webViewLink",
      ignoreDefaultVisibility: "true",
    });
    const start = await this.client.request<void>({
      url: `https://www.googleapis.com/upload/drive/v3/files?${query}`,
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": file.mimeType,
        "X-Upload-Content-Length": String(file.data.byteLength),
      },
      data: { name: file.filename, mimeType: file.mimeType, parents: [folderId] },
      retry: false,
    });
    const uploadUrl = start.headers.get("location");
    if (!uploadUrl) throw new Error("Drive files.create returned no Location upload URL");

    // A resumable upload also supports a single content PUT, including files over 5 MB.
    const { data: uploaded } = await this.client.request<UploadedFile>({
      url: uploadUrl,
      method: "PUT",
      headers: { "Content-Type": file.mimeType, "Content-Length": String(file.data.byteLength) },
      data: file.data,
      retry: false,
    });
    if (!uploaded.webViewLink) {
      throw new Error(`Drive upload returned no webViewLink for file ${uploaded.id}`);
    }

    if (this.config.sharing.kind === "domain-readable") {
      await this.client.request({
        url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(uploaded.id)}/permissions?supportsAllDrives=true`,
        method: "POST",
        data: { type: "domain", role: "reader", domain: this.config.sharing.domain },
        retry: false,
      });
    }
    // Drive requires permission updates on a single file to run sequentially.
    for (const emailAddress of new Set(readers)) {
      await this.client.request({
        method: "POST", url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(uploaded.id)}/permissions`,
        params: { supportsAllDrives: "true", sendNotificationEmail: "false" },
        data: { type: "user", role: "reader", emailAddress }, retry: false,
      });
    }
    if (spacePermissionId) {
      const { data: grant } = await this.client.request<{ type: string; deleted?: boolean; permissionDetails?: { inheritedFrom?: string }[] }>({
        method: "GET",
        url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(uploaded.id)}/permissions/${encodeURIComponent(spacePermissionId)}`,
        params: { supportsAllDrives: "true", fields: "type,deleted,permissionDetails(inheritedFrom)" }, retry: false,
      });
      if (grant.type !== "group" || grant.deleted || !grant.permissionDetails?.some(d => d.inheritedFrom === folderId)) {
        throw new Error(`Drive file ${uploaded.id} is missing the Chat space permission inherited from folder ${folderId}`);
      }
    }
    return uploaded.webViewLink;
  }
}
