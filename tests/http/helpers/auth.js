"use strict";

const { createClient } = require("./client");

const USERNAME = process.env.TEST_USERNAME || "admin";
const PASSWORD = process.env.TEST_PASSWORD || "admin123";

if (!process.env.TEST_USERNAME || !process.env.TEST_PASSWORD) {
	// eslint-disable-next-line no-console
	console.warn(
		"[tests/http] TEST_USERNAME/TEST_PASSWORD not set - using the default dev credentials " +
		"(admin/admin123). Set both in .env.test for any non-local target."
	);
}

// One login per test file: the platform limits /auth/* to 10 requests a minute per IP, and a suite that logs in
// once per test (plus the coverage run probing the other auth routes) goes over it.
let cached = null;

function login() {
	if (!cached) cached = loginOnce().catch(err => { cached = null; throw err; });
	return cached;
}

async function loginOnce() {
	const client = createClient();
	const res = await client.post("/auth/login", {
		username: USERNAME,
		password: PASSWORD,
		deviceType: "web"
	});

	if (res.status !== 200 || !res.data || !res.data.accessToken) {
		throw new Error(
			`[tests/http] Login failed for "${USERNAME}": ${res.status} ${JSON.stringify(res.data)}`
		);
	}

	return res.data;
}

function authedClient(accessToken) {
	return createClient({ Authorization: `Bearer ${accessToken}` });
}

module.exports = { login, authedClient };
