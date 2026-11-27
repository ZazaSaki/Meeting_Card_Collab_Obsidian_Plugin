// REST client for the sync server. The HTTP function is injected: Obsidian's requestUrl in the
// plugin (no CORS), fetch in tests.

import type { Role } from "./protocol";

export interface HttpRequest {
	url: string;
	method: string;
	headers: Record<string, string>;
	body?: string;
}

export interface HttpResponse {
	status: number;
	json: unknown;
}

export type HttpFn = (req: HttpRequest) => Promise<HttpResponse>;

export interface ApiUser {
	id: string;
	email: string;
	name: string;
	isAdmin: boolean;
}

export interface ApiWorkspace {
	id: string;
	name: string;
	role: Role;
	ownerId: string;
}

export interface Tokens {
	accessToken: string;
	refreshToken: string;
	accessExpiresAt: number;
	refreshExpiresAt: number;
}

export interface AuthResult extends Tokens {
	user: ApiUser;
	joined?: { workspaceId: string; role: Role } | null;
}

export interface Member {
	userId: string;
	name: string;
	email: string;
	role: Role;
	joinedAt: number;
}

export class ApiError extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

/** http://host:8787 -> ws://host:8787/collab (https -> wss) */
export function collabUrl(serverUrl: string): string {
	const base = serverUrl.trim().replace(/\/+$/, "");
	return base.replace(/^http(s?):\/\//i, (_m, s) => `ws${s}://`) + "/collab";
}

export function normalizeServerUrl(url: string): string {
	let u = url.trim().replace(/\/+$/, "");
	if (u && !/^https?:\/\//i.test(u)) u = "http://" + u;
	return u;
}

export class CollabApi {
	constructor(private baseUrl: () => string, private http: HttpFn) {}

	private async call<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
		const base = this.baseUrl();
		if (!base) throw new ApiError(0, "Set the server URL first");
		const headers: Record<string, string> = { "Content-Type": "application/json" };
		if (token) headers.Authorization = `Bearer ${token}`;
		let res: HttpResponse;
		try {
			res = await this.http({ url: base + path, method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
		} catch (e) {
			throw new ApiError(0, `Cannot reach the server (${e instanceof Error ? e.message : String(e)})`);
		}
		if (res.status >= 400) {
			const msg = (res.json as { error?: string } | null)?.error ?? `HTTP ${res.status}`;
			throw new ApiError(res.status, msg);
		}
		return res.json as T;
	}

	health() {
		return this.call<{ ok: boolean }>("GET", "/health");
	}

	status() {
		return this.call<{ hasUsers: boolean; openRegistration: boolean; setupCodeRequired?: boolean }>("GET", "/auth/status");
	}

	register(email: string, password: string, name: string, inviteCode?: string) {
		return this.call<AuthResult>("POST", "/auth/register", { email, password, name, inviteCode: inviteCode || undefined });
	}

	login(email: string, password: string) {
		return this.call<AuthResult>("POST", "/auth/login", { email, password });
	}

	refresh(refreshToken: string) {
		return this.call<AuthResult>("POST", "/auth/refresh", { refreshToken });
	}

	logout(refreshToken: string) {
		return this.call<{ ok: boolean }>("POST", "/auth/logout", { refreshToken });
	}

	me(token: string) {
		return this.call<{ user: ApiUser; workspaces: ApiWorkspace[] }>("GET", "/me", undefined, token);
	}

	createWorkspace(token: string, name: string) {
		return this.call<ApiWorkspace>("POST", "/workspaces", { name }, token);
	}

	createInvite(token: string, workspaceId: string, role: "editor" | "viewer", expiresInDays = 7) {
		return this.call<{ code: string; role: string; expiresAt: number }>("POST", `/workspaces/${encodeURIComponent(workspaceId)}/invites`, { role, expiresInDays }, token);
	}

	acceptInvite(token: string, code: string) {
		return this.call<ApiWorkspace>("POST", `/invites/${encodeURIComponent(code.trim())}/accept`, {}, token);
	}

	members(token: string, workspaceId: string) {
		return this.call<{ members: Member[] }>("GET", `/workspaces/${encodeURIComponent(workspaceId)}/members`, undefined, token);
	}
}

/**
 * Keeps a valid access token: refreshes (rotating the refresh token) shortly before it expires.
 * Concurrent callers share one refresh.
 */
export class Session {
	private refreshing: Promise<string> | null = null;

	constructor(
		private api: CollabApi,
		private getTokens: () => Tokens | null,
		private saveTokens: (t: Tokens | null, user?: ApiUser) => Promise<void>,
		private now: () => number = Date.now,
	) {}

	get loggedIn(): boolean {
		const t = this.getTokens();
		return !!t && t.refreshExpiresAt > this.now();
	}

	async accessToken(): Promise<string> {
		const t = this.getTokens();
		if (!t) throw new ApiError(401, "Not logged in");
		if (t.accessExpiresAt - this.now() > 60_000) return t.accessToken;
		this.refreshing ??= (async () => {
			try {
				const r = await this.api.refresh(t.refreshToken);
				await this.saveTokens(pickTokens(r), r.user);
				return r.accessToken;
			} catch (e) {
				if (e instanceof ApiError && e.status === 401) await this.saveTokens(null);
				throw e;
			} finally {
				this.refreshing = null;
			}
		})();
		return this.refreshing;
	}
}

export function pickTokens(r: Tokens): Tokens {
	return { accessToken: r.accessToken, refreshToken: r.refreshToken, accessExpiresAt: r.accessExpiresAt, refreshExpiresAt: r.refreshExpiresAt };
}
