"use strict";

// The git helper used to update plugins and the application. It runs real git against throw-away repositories
// in the temp folder: a remote, a working copy which is behind, and a second copy used to publish commits.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const GITOPS = require("../../api/lib/admin/gitops");

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();

let tmp, remote, work, other;

function publish(file, text, message) {
	fs.writeFileSync(path.join(other, file), text);
	git(other, "add", ".");
	git(other, "commit", "-m", message);
	git(other, "push", "origin", "HEAD");
}

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gitops-"));
	remote = path.join(tmp, "remote.git");
	work = path.join(tmp, "work");
	other = path.join(tmp, "other");

	git(tmp, "init", "--bare", "-b", "main", remote);
	git(tmp, "clone", remote, other);
	fs.writeFileSync(path.join(other, "a.txt"), "one");
	git(other, "add", ".");
	git(other, "commit", "-m", "first");
	git(other, "push", "origin", "HEAD:main");
	git(tmp, "clone", remote, work);
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("isRepo", () => {
	test("only a folder with its own .git is a repository, not a folder inside another repository", () => {
		const inner = path.join(work, "plugins", "p");
		fs.mkdirSync(inner, { recursive: true });
		expect(GITOPS.isRepo(work)).toBe(true);
		expect(GITOPS.isRepo(inner)).toBe(false);
	});
});

describe("check", () => {
	test("says a copy is up to date, then how far behind after a new commit", async () => {
		expect((await GITOPS.check(work)).upToDate).toBe(true);

		publish("a.txt", "two", "second");
		const state = await GITOPS.check(work);
		expect(state.behind).toBe(1);
		expect(state.commits[0].subject).toBe("second");
	});

	test("a folder which is not a repository is refused", async () => {
		await expect(GITOPS.check(tmp)).rejects.toMatchObject({ type: "NOT_A_REPO" });
	});
});

describe("update", () => {
	test("fast-forwards and tells which files changed", async () => {
		const before = (await GITOPS.info(work)).commit;
		publish("b.txt", "new", "add b");

		let seen;
		const result = await GITOPS.update(work, async change => { seen = change; });

		expect(result.updated).toBe(true);
		expect(result.from).toBe(before);
		expect(seen.files).toEqual(["b.txt"]);
		expect(fs.existsSync(path.join(work, "b.txt"))).toBe(true);
	});

	test("does nothing when there is nothing new", async () => {
		const result = await GITOPS.update(work);
		expect(result.updated).toBe(false);
	});

	test("puts the code back when a step after the update fails", async () => {
		const before = (await GITOPS.info(work)).commit;
		publish("b.txt", "new", "add b");

		await expect(GITOPS.update(work, async () => { throw new Error("install failed"); }))
			.rejects.toMatchObject({ rolledBack: true });

		expect((await GITOPS.info(work)).commit).toBe(before);
		expect(fs.existsSync(path.join(work, "b.txt"))).toBe(false);
	});

	test("refuses to update over uncommitted changes, which a rollback would erase", async () => {
		publish("b.txt", "new", "add b");
		fs.writeFileSync(path.join(work, "a.txt"), "edited here");

		await expect(GITOPS.update(work)).rejects.toMatchObject({ type: "DIRTY" });
		expect(fs.readFileSync(path.join(work, "a.txt"), "utf8")).toBe("edited here");
	});

	test("refuses when local and remote commits differ", async () => {
		fs.writeFileSync(path.join(work, "local.txt"), "x");
		git(work, "add", ".");
		git(work, "commit", "-m", "local");
		publish("b.txt", "new", "remote");

		await expect(GITOPS.update(work)).rejects.toMatchObject({ type: "DIVERGED" });
	});

	test("untracked files do not block an update", async () => {
		publish("b.txt", "new", "add b");
		fs.writeFileSync(path.join(work, "scratch.log"), "noise");

		expect((await GITOPS.update(work)).updated).toBe(true);
	});
});

describe("rollback", () => {
	test("puts the folder back to an earlier commit", async () => {
		const first = (await GITOPS.info(work)).commit;
		publish("b.txt", "new", "add b");
		await GITOPS.update(work);

		await GITOPS.rollback(work, first);
		expect((await GITOPS.info(work)).commit).toBe(first);
	});

	test("takes only a commit id, not an option or a name", async () => {
		await expect(GITOPS.rollback(work, "--hard")).rejects.toMatchObject({ type: "INVALID_COMMIT" });
		await expect(GITOPS.rollback(work, "deadbeef")).rejects.toMatchObject({ type: "COMMIT_NOT_FOUND" });
	});
});

describe("redact", () => {
	test("hides the user and password of a URL", () => {
		expect(GITOPS.redact("fatal: https://user:token@example.com/x.git failed")).toBe("fatal: https://***@example.com/x.git failed");
		expect(GITOPS.redact("https://example.com/x.git")).toBe("https://example.com/x.git");
	});
});
