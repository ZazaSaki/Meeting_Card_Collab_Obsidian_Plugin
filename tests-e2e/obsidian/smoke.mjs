import { join } from "node:path";
import { homedir } from "node:os";
import { Obsidian, installPlugin, resetVault, startXvfb, sleep, writeVaultFile, SCRATCH } from "./harness.mjs";

const VA = join(homedir(), "Projects", "MeetingComposer-TestVault-A");
const xvfb = startXvfb();
await sleep(500);
resetVault(VA);
writeVaultFile(VA, "Atas/hello.md", "# Aveiro\nHello #open-card\n");
installPlugin(VA);
const A = new Obsidian("A", VA, 9351);
A.launch();
try {
	await A.connect();
	await sleep(4000);
	console.log(await A.eval(`JSON.stringify({ vault: app.vault.getName(), base: app.vault.adapter.basePath, files: app.vault.getFiles().map(f => f.path), plugins: Object.keys(app.plugins.plugins), enabled: app.plugins.isEnabled?.() })`));
	await A.screenshot(join(SCRATCH, "smoke.png"));
} catch (e) {
	console.error("FAILED", e.message, "\n", A.log.slice(-3000));
} finally {
	await A.close();
	if (xvfb) process.kill(-xvfb.pid);
}
