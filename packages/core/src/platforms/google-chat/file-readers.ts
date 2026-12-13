import { googleErrorStatus, type GoogleApi } from "./api.js";

interface MembershipPage {
  memberships?: Array<{ state?: string; member?: { type?: string; email?: string }; groupMember?: { name: string } }>;
  nextPageToken?: string;
}

/** An incomplete or hidden roster needs a native attachment with Chat-managed access. */
export async function chatFileReaders(api: GoogleApi, space: string): Promise<string[] | undefined> {
  const readers = new Set<string>();
  let pageToken: string | undefined;
  do {
    let page: MembershipPage;
    try {
      page = await api.request("media", { method: "GET", url: `https://chat.googleapis.com/v1/${space}/members`,
        params: { showGroups: "true", pageSize: "1000", fields: "memberships(state,member(type,email),groupMember(name)),nextPageToken",
          ...(pageToken ? { pageToken } : {}) } });
    } catch (error) {
      // The upload user can lack roster consent or membership in this conversation.
      if ([403, 404].includes(googleErrorStatus(error) ?? 0)) return undefined;
      throw error;
    }
    for (const membership of page.memberships ?? []) {
      if (membership.state === "INVITED" || membership.state === "NOT_A_MEMBER") continue;
      if (membership.member?.type === "BOT") continue;
      const email = membership.member?.email?.trim();
      if (membership.state !== "JOINED" || membership.groupMember || membership.member?.type !== "HUMAN" || !email) return undefined;
      readers.add(email.toLowerCase());
    }
    pageToken = page.nextPageToken;
  } while (pageToken);
  return readers.size ? [...readers] : undefined;
}
