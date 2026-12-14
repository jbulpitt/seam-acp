# Shared Drive uploads

The Google Chat adapter uses `GoogleDriveUploader.uploadForSpace` to
upload bytes and grant the destination conversation's current participants
viewer access before posting the Drive link. A configured space folder uses Google's space-wide viewer grant. See [Google Chat attachment
delivery](google-chat.md#attachment-delivery) for roster consent and native
Chat delivery.

## Configuration

`loadGoogleDriveUploadConfig()` reads these names, independently of bot boot:

- `GOOGLE_CHAT_CREDENTIALS_FILE`: service-account JSON key path. The account
  itself must be a member of the Shared Drive; no user impersonation is used.
- `GOOGLE_CHAT_DRIVE_FOLDER_ID`: Shared Drive root or folder ID. Unset means
  uploads are disabled; files are never sent to My Drive by default.
- `GOOGLE_CHAT_DRIVE_SHARING_POLICY`: explicitly `members-only` or
  `domain-readable`; there is no implicit policy.
- `GOOGLE_CHAT_DRIVE_DOMAIN`: required for `domain-readable`.

The file inherits its parent's permissions. Under `members-only` the uploader
adds only the supplied readers. Standalone uploads with no readers inherit
the folder's access.
Configure the drive/folder without broader inherited sharing if only members
should have access. The create request bypasses the domain's default file
visibility. `domain-readable` additionally grants `type=domain`, `role=reader`
to the configured domain. A posted link does not itself grant access.

## Space folder setup

For a space with a Google Group or an unreadable roster, a space manager or
other account with sharing rights can provision a folder once:

1. Create a dedicated folder directly under the configured upload root.
2. In the destination Chat space, insert that folder from Drive. In Google's
   access dialog select **Share with the space** and **Viewer**, then send.
3. Read the folder's Drive `permissions.list` before and after sharing
   (include `supportsAllDrives=true` and fields `permissions(id,type,role,permissionDetails)`).
   Record the ID of the group permission just granted to this exact space.
   Use a separate folder for each space.
4. Set `GOOGLE_CHAT_DRIVE_SPACE_FOLDERS` to a JSON object keyed by the Chat
   space resource, then apply the controller configuration. For example:

   ```json
   {"spaces/SPACE_ID":{"folderId":"DRIVE_FOLDER_ID","permissionId":"SPACE_GRANT_ID"}}
   ```

Uploads for a mapped space use its folder even when the roster is visible.
Seam reads the new file's permission to confirm it inherited the recorded
grant from that folder before it posts the link. Membership changes are
managed by Google. Other spaces use the paginated recipient list. If the
roster is inaccessible in a bot DM, Seam can resolve its one human's
canonical Google ID to a joined member with the same ID in a mutual Chat
space. It reads only that member's profile. If it cannot verify the complete
audience, delivery stops before upload.
A policy or inherited-permission failure after upload leaves the original in
Drive and withholds the Chat link.

[Google's space-folder sharing instructions](https://support.google.com/drive/answer/7166529)

## Shared Drive setup

Enable the Drive API, create a Shared Drive (and optionally an output folder),
and add the service-account email as Content manager. Service accounts are
outside the Workspace domain, so the drive must permit that membership.
Permit per-file sharing with the intended recipients, including shared-drive
nonmembers who participate in the chat. Record the
root/folder ID and choose the policy in deployment config.

The module uses the existing Google auth library with the `drive` scope and
Drive API v3 `files.create` (`supportsAllDrives=true`, explicit parent), followed
by a single resumable content PUT. It adds no retry or fallback policy. Auth,
upload, and permission errors propagate unchanged, including provider details
and transport causes. If sharing fails after upload, the file remains in Drive
and the operation rejects; it does not return a misleading accessible link.

References: [files.create](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/create),
[uploads](https://developers.google.com/workspace/drive/api/guides/manage-uploads),
[permissions.create](https://developers.google.com/workspace/drive/api/reference/rest/v3/permissions/create),
[sharing](https://developers.google.com/workspace/drive/api/guides/manage-sharing),
[Shared Drives](https://developers.google.com/workspace/drive/api/guides/manage-shareddrives).
