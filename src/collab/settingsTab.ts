// "Sync server" section of the plugin settings tab.

import { Notice, Setting } from "obsidian";
import { ApiError, ApiWorkspace } from "./api";
import { parseFolderList } from "./protocol";
import type { CollabManager, CollabSettings } from "./CollabManager";

function errMsg(e: unknown): string {
	if (e instanceof ApiError) return e.message;
	return e instanceof Error ? e.message : String(e);
}

export function renderCollabSettings(
	containerEl: HTMLElement,
	mgr: CollabManager,
	settings: CollabSettings,
	save: () => Promise<void>,
	minutesDir: string,
	redraw: () => void,
): () => void {
	new Setting(containerEl).setName("Sync server (live collaboration)").setHeading();
	containerEl.createEl("p", {
		cls: "setting-item-description",
		text:
			"Connect this vault to a Meeting Composer sync server: the synced folders (the minutes folder by default) and every .orgboard file stay in sync with the other members of a workspace, " +
			"with live typing and cursors. Only the synced folders leave this computer. On the first sync nothing is deleted or overwritten: " +
			"if a note differs, the server version is kept and yours is saved as “… (conflict date).md”.",
	});

	new Setting(containerEl)
		.setName("Server URL")
		.setDesc("The address of your Meeting Composer sync server, for example https://sync.example.com or http://192.168.1.10:8787 on your own network. Use https:// for anything reachable from the internet.")
		.addText(t => t
			.setPlaceholder("https://sync.example.com")
			.setValue(settings.serverUrl)
			.onChange(async v => {
				settings.serverUrl = v.trim();
				await save();
			}))
		.addButton(b => b.setButtonText("Test").onClick(async () => {
			try {
				await mgr.api.health();
				const st = await mgr.api.status();
				new Notice(
					st.hasUsers
						? "Server reachable."
						: st.setupCodeRequired
							? "Server reachable. No accounts yet: create the first (admin) account with the server's setup code in the Invite code field."
							: "Server reachable. No accounts yet: the first account you create becomes the admin.",
				);
			} catch (e) {
				new Notice(`Server not reachable: ${errMsg(e)}`);
			}
		}));

	const loggedIn = !!settings.tokens && mgr.session.loggedIn;
	if (!loggedIn) {
		let email = settings.email;
		let password = "";
		let name = "";
		let invite = "";
		new Setting(containerEl).setName("E-mail").addText(t => t.setValue(email).onChange(v => (email = v.trim())));
		new Setting(containerEl).setName("Password").addText(t => {
			t.inputEl.type = "password";
			t.onChange(v => (password = v));
		});
		new Setting(containerEl)
			.setName("Log in")
			.setDesc("Use an existing account on the server.")
			.addButton(b => b.setButtonText("Log in").setCta().onClick(async () => {
				b.setDisabled(true);
				try {
					const u = await mgr.login(email, password);
					new Notice(`Logged in as ${u.name}`);
					redraw();
				} catch (e) {
					new Notice(`Login failed: ${errMsg(e)}`);
				} finally {
					b.setDisabled(false);
				}
			}));
		const reg = new Setting(containerEl)
			.setName("Create an account")
			.setDesc("Display name (shown next to your cursor) and the invite code a workspace owner gave you. The very first account on a new server uses the server's setup code instead (if one is configured).");
		reg.addText(t => t.setPlaceholder("Display name").onChange(v => (name = v)));
		reg.addText(t => t.setPlaceholder("Invite code").onChange(v => (invite = v.trim())));
		reg.addButton(b => b.setButtonText("Create account").onClick(async () => {
			b.setDisabled(true);
			try {
				const u = await mgr.register(email, password, name, invite);
				new Notice(`Account created: ${u.name}`);
				redraw();
			} catch (e) {
				new Notice(`Could not create the account: ${errMsg(e)}`);
			} finally {
				b.setDisabled(false);
			}
		}));
		return () => {};
	}

	new Setting(containerEl)
		.setName("Account")
		.setDesc(`Logged in as ${settings.user?.name ?? "?"} (${settings.user?.email ?? settings.email})`)
		.addButton(b => b.setButtonText("Log out").onClick(async () => {
			await mgr.logout();
			redraw();
		}));

	const wsSetting = new Setting(containerEl)
		.setName("Workspace")
		.setDesc(settings.workspaceId ? `Current: ${settings.workspaceName} (${settings.workspaceRole})` : "Choose the workspace this vault syncs with.");
	let list: ApiWorkspace[] = [];
	wsSetting.addDropdown(d => {
		d.addOption("", settings.workspaceId ? settings.workspaceName : "— choose —");
		if (settings.workspaceId) d.setValue("");
		mgr.workspaces().then(ws => {
			list = ws;
			d.selectEl.empty();
			if (!settings.workspaceId) d.addOption("", "— choose —");
			for (const w of ws) d.addOption(w.id, `${w.name} (${w.role})`);
			if (settings.workspaceId) d.setValue(settings.workspaceId);
		}, e => new Notice(`Could not load workspaces: ${errMsg(e)}`));
		d.onChange(async id => {
			const ws = list.find(w => w.id === id);
			if (ws) {
				await mgr.chooseWorkspace(ws);
				redraw();
			}
		});
	});

	let newName = "";
	new Setting(containerEl)
		.setName("Create a workspace")
		.setDesc("You become its owner and can invite people.")
		.addText(t => t.setPlaceholder("Workspace name").onChange(v => (newName = v)))
		.addButton(b => b.setButtonText("Create").onClick(async () => {
			try {
				const ws = await mgr.createWorkspace(newName);
				new Notice(`Workspace “${ws.name}” created`);
				redraw();
			} catch (e) {
				new Notice(`Could not create the workspace: ${errMsg(e)}`);
			}
		}));

	let code = "";
	new Setting(containerEl)
		.setName("Join with an invite code")
		.addText(t => t.setPlaceholder("XXXX-XXXX-XXXX").onChange(v => (code = v)))
		.addButton(b => b.setButtonText("Join").onClick(async () => {
			try {
				const ws = await mgr.joinWorkspace(code);
				new Notice(`Joined “${ws.name}” as ${ws.role}`);
				redraw();
			} catch (e) {
				new Notice(`Could not join: ${errMsg(e)}`);
			}
		}));

	if (settings.workspaceRole === "owner") {
		let role: "editor" | "viewer" = "editor";
		const inv = new Setting(containerEl)
			.setName("Invite someone")
			.setDesc("Creates a one-time code (valid 7 days). Editors can change notes; viewers only read (also on the web page).");
		inv.addDropdown(d => d.addOption("editor", "Editor").addOption("viewer", "Viewer").setValue(role).onChange(v => (role = v as "editor" | "viewer")));
		inv.addButton(b => b.setButtonText("Create invite code").onClick(async () => {
			try {
				const c = await mgr.createInvite(role);
				inv.setDesc(`Invite code (${role}): ${c} — share it with one person; it works once.`);
				await navigator.clipboard?.writeText(c).catch(() => undefined);
				new Notice(`Invite code ${c} copied to the clipboard`, 10000);
			} catch (e) {
				new Notice(`Could not create an invite: ${errMsg(e)}`);
			}
		}));
	}

	new Setting(containerEl)
		.setName("Synced folders")
		.setDesc(
			`Markdown files under these folders are synced, one folder per line (empty = the minutes directory “${minutesDir || "/"}”; “/” = the whole vault). ` +
			"Every .orgboard file is synced too. Adding a folder never deletes anything: its notes go through the same safe first sync. " +
			"Removing one only stops syncing it.",
		)
		.addTextArea(t => {
			t.inputEl.rows = 4;
			t.setPlaceholder(minutesDir || "/").setValue(settings.folders.map(f => f || "/").join("\n"));
			t.onChange(async v => {
				settings.folders = parseFolderList(v);
				await save();
			});
			// Apply the new scope when editing is done (restart picks up notes in newly added folders).
			let applied = JSON.stringify(settings.folders);
			t.inputEl.addEventListener("blur", () => {
				const now = JSON.stringify(settings.folders);
				if (now === applied) return;
				applied = now;
				if (settings.enabled) void mgr.restart();
			});
		});

	const statusDesc = () => {
		const st = mgr.status();
		if (!settings.enabled) return "Off.";
		if (!st) return "Starting…";
		return `${st.state}${st.message ? ` — ${st.message}` : ""} · ${st.files} files · online: ${st.online.join(", ") || "—"}${st.pending ? ` · ${st.pending} pending` : ""}`;
	};
	const toggle = new Setting(containerEl)
		.setName("Live sync")
		.setDesc(statusDesc())
		.addToggle(t => t.setValue(settings.enabled).setDisabled(!settings.workspaceId).onChange(async v => {
			settings.enabled = v;
			await save();
			if (v) await mgr.start();
			else await mgr.stop();
			toggle.setDesc(statusDesc());
		}));
	const off = mgr.onStatus(() => toggle.setDesc(statusDesc()));

	new Setting(containerEl)
		.setName("Reset local sync state")
		.setDesc("Forgets what this vault knows about the workspace (IndexedDB) and runs the first sync again on the next start. Your notes are not changed; differing notes get conflict copies.")
		.addButton(b => b.setButtonText("Reset").setWarning().onClick(async () => {
			const n = await mgr.resetLocalState();
			new Notice(`Local sync state cleared (${n} databases). Turn Live sync on again to re-sync.`);
			redraw();
		}));

	new Setting(containerEl)
		.setName("Debug logging")
		.setDesc("Write sync activity to the developer console (for troubleshooting).")
		.addToggle(t => t.setValue(settings.debugLog).onChange(async v => {
			settings.debugLog = v;
			await save();
		}));

	return off;
}
