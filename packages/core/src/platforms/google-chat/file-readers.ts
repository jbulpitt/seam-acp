import { googleErrorStatus, type GoogleApi } from "./api.js";

const root = "https://chat.googleapis.com/v1";
interface Membership {
  state?: string;
  member?: { name?: string; type?: string; email?: string };
  groupMember?: { name: string };
}
interface MembershipPage { memberships?: Membership[]; nextPageToken?: string }
interface SpaceCounts { spaceType?: string; membershipCount?: { joinedDirectHumanUserCount?: number; joinedGroupCount?: number } }

// A bot DM has one human. Resolve only that same Google user in a shared space.
async function directMessageReader(api: GoogleApi, space: string): Promise<string | undefined> {
  const target = await api.request<SpaceCounts>("chat", { method: "GET", url: `${root}/${space}`,
    params: { fields: "spaceType,membershipCount" } });
  if (target.spaceType !== "DIRECT_MESSAGE" || target.membershipCount?.joinedDirectHumanUserCount !== 1
    || target.membershipCount.joinedGroupCount) return undefined;
  const page = await api.request<MembershipPage>("chat", { method: "GET", url: `${root}/${space}/members`,
    params: { pageSize: "1000", fields: "memberships(state,member(type,name)),nextPageToken" } });
  const humans = page.memberships?.filter(m => m.state === "JOINED" && m.member?.type === "HUMAN");
  const user = humans?.[0]?.member?.name;
  if (page.nextPageToken || humans?.length !== 1 || !user?.startsWith("users/")) return undefined;
  let pageToken: string | undefined;
  do {
    const rooms: { spaces?: { name: string }[]; nextPageToken?: string } = await api.request("chat", {
      method: "GET", url: `${root}/spaces`, params: { filter: 'spaceType = "SPACE"', pageSize: "100",
        fields: "spaces(name),nextPageToken", ...(pageToken ? { pageToken } : {}) },
    });
    for (const room of rooms.spaces ?? []) {
      try {
        const m: Membership = await api.request<Membership>("media", { method: "GET",
          url: `${root}/${room.name}/members/${encodeURIComponent(user.slice("users/".length))}`,
          params: { fields: "state,member(name,type,email)" } });
        if (m.state === "JOINED" && m.member?.type === "HUMAN" && m.member.name === user && m.member.email?.trim()) {
          return m.member.email.trim().toLowerCase();
        }
      } catch (error) {
        if (![403, 404].includes(googleErrorStatus(error) ?? 0)) throw error;
      }
    }
    pageToken = rooms.nextPageToken;
  } while (pageToken);
  return undefined;
}

export async function chatFileReaders(api: GoogleApi, space: string): Promise<string[]> {
  const setup = `Share a folder with ${space} in Google Chat and configure GOOGLE_CHAT_DRIVE_SPACE_FOLDERS`;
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
      if ([403, 404].includes(googleErrorStatus(error) ?? 0)) {
        const email = await directMessageReader(api, space);
        if (email) return [email];
        throw new Error(`Cannot list ${space} members: ${error instanceof Error ? error.message : String(error)}. ${setup}`, { cause: error });
      }
      throw error;
    }
    for (const membership of page.memberships ?? []) {
      if (membership.state === "INVITED" || membership.state === "NOT_A_MEMBER") continue;
      if (membership.member?.type === "BOT") continue;
      const email = membership.member?.email?.trim();
      if (membership.state !== "JOINED" || membership.groupMember || membership.member?.type !== "HUMAN" || !email) {
        throw new Error(`Google Chat returned a group or unreadable member in ${space}. ${setup}`);
      }
      readers.add(email.toLowerCase());
    }
    pageToken = page.nextPageToken;
  } while (pageToken);
  if (!readers.size) throw new Error(`Google Chat returned no addressable members. ${setup}`);
  const { membershipCount } = await api.request<SpaceCounts>(
    "chat", { method: "GET", url: `https://chat.googleapis.com/v1/${space}`, params: { fields: "membershipCount" } });
  if (membershipCount?.joinedDirectHumanUserCount !== readers.size || membershipCount.joinedGroupCount) {
    throw new Error(`The addressable roster does not cover the full membership of ${space}. ${setup}`);
  }
  return [...readers];
}
