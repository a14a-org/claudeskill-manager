/**
 * Login code limits, tested against a real PostgreSQL database (TEST_DATABASE_URL).
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { Hono } from "hono";
import postgres from "postgres";

const url = process.env["TEST_DATABASE_URL"];
if (!url && process.env["CI"]) throw new Error("TEST_DATABASE_URL is required in CI");
const options = { skip: url ? false : "TEST_DATABASE_URL is not set" };

const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const LIMITS = [
	"OTP_RATE_LIMIT",
	"OTP_DAILY_LIMIT",
	"OTP_MAX_ATTEMPTS",
	"OTP_IP_REQUEST_LIMIT",
	"OTP_IP_VERIFY_LIMIT",
	"TRUSTED_PROXY_HOPS",
];

let sql: postgres.Sql;
let app: Hono;
let closeDb: () => Promise<void>;
const sentCodes = new Map<string, string>();
const realLog = console.log;

before(async () => {
	if (!url) return;
	sql = postgres(url, { max: 1, onnotice: () => {} });
	await migrate(drizzle(sql), { migrationsFolder: drizzleDir });
	// The production script must be safe on a database that already has the change
	await sql.unsafe(await readFile(`${drizzleDir}/prod/20261222_otp_attempt_limits.sql`, "utf8"));

	process.env["DATABASE_URL"] = url;
	process.env["NODE_ENV"] = "test";
	// Outside production the code is logged instead of mailed
	console.log = (...args: unknown[]) => {
		const match = /^\[DEV\] OTP code for (.+): (\d{6})$/.exec(String(args[0]));
		if (match) sentCodes.set(match[1]!, match[2]!);
		else realLog(...args);
	};
	app = (await import("./auth.js")).authRoutes;
	closeDb = (await import("../db/index.js")).closeDb;
});

after(async () => {
	console.log = realLog;
	if (!url) return;
	await closeDb();
	await sql.end();
});

beforeEach(() => {
	for (const name of LIMITS) delete process.env[name];
});

const newEmail = () => `${randomUUID()}@example.test`;
const byte = () => Math.floor(Math.random() * 256);
const newIp = () => `10.${byte()}.${byte()}.${byte()}`;

const post = (path: string, body: object, forwardedFor = newIp()) =>
	app.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json", "X-Forwarded-For": forwardedFor },
		body: JSON.stringify(body),
	});

const requestCode = async (email: string): Promise<string> => {
	assert.equal((await post("/otp/request", { email })).status, 200);
	return sentCodes.get(email)!;
};

const verify = async (email: string, code: string, forwardedFor?: string) =>
	(await post("/otp/verify", { email, code }, forwardedFor)).status;

const wrong = (code: string, offset = 1) =>
	String((Number(code) + offset) % 1000000).padStart(6, "0");

test("a correct code logs in once, also after a typo", options, async () => {
	const email = newEmail();
	const code = await requestCode(email);
	assert.equal(await verify(email, wrong(code)), 401);

	const response = await post("/otp/verify", { email, code });
	assert.equal(response.status, 200);
	const body = (await response.json()) as { refreshToken: string; user: { email: string } };
	assert.equal(body.user.email, email);
	assert.equal((await post("/refresh", { refreshToken: body.refreshToken })).status, 200);

	assert.equal(await verify(email, code), 401);
});

test("a code stops working after five wrong guesses", options, async () => {
	const email = newEmail();
	const code = await requestCode(email);
	for (let i = 1; i <= 5; i++) assert.equal(await verify(email, wrong(code, i)), 401);
	assert.equal(await verify(email, code), 401);

	// A new code works again
	assert.equal(await verify(email, await requestCode(email)), 200);
});

test("a new code replaces the earlier one", options, async () => {
	const email = newEmail();
	const first = await requestCode(email);
	let second = await requestCode(email);
	if (second === first) second = await requestCode(email);
	assert.equal(await verify(email, first), 401);
	assert.equal(await verify(email, second), 200);
	// Using the newest code does not bring the earlier one back
	assert.equal(await verify(email, first), 401);
});

test("parallel guesses cannot get past the attempt limit", options, async () => {
	const email = newEmail();
	const code = await requestCode(email);
	await Promise.all(Array.from({ length: 30 }, (_, i) => verify(email, wrong(code, i + 1))));
	const [row] = await sql`SELECT attempts FROM otp_codes WHERE email = ${email}`;
	assert.equal(row?.["attempts"], 5);
	assert.equal(await verify(email, code), 401);
});

test("parallel use of a correct code gives one session", options, async () => {
	const email = newEmail();
	const code = await requestCode(email);
	const statuses = await Promise.all(Array.from({ length: 5 }, () => verify(email, code)));
	assert.equal(statuses.filter((status) => status === 200).length, 1);
});

test("an expired code is refused", options, async () => {
	const email = newEmail();
	const code = await requestCode(email);
	await sql`UPDATE otp_codes SET expires_at = expires_at - interval '11 minutes' WHERE email = ${email}`;
	assert.equal(await verify(email, code), 401);
});

test("codes are not stored readable", options, async () => {
	const email = newEmail();
	const code = await requestCode(email);
	const [row] = await sql`SELECT code FROM otp_codes WHERE email = ${email}`;
	assert.match(row?.["code"], /^[0-9a-f]{64}$/);
	assert.notEqual(row?.["code"], code);
});

test("code requests are limited per email per minute", options, async () => {
	const email = newEmail();
	for (let i = 0; i < 5; i++) await requestCode(email);
	assert.equal((await post("/otp/request", { email })).status, 429);
});

test("code requests are limited per email per day", options, async () => {
	process.env["OTP_RATE_LIMIT"] = "1000";
	const email = newEmail();
	for (let i = 0; i < 20; i++) await requestCode(email);
	assert.equal((await post("/otp/request", { email })).status, 429);
});

test("a used-up daily limit leaves sessions alone and can be cleared", options, async () => {
	process.env["OTP_DAILY_LIMIT"] = "1";
	const email = newEmail();
	const login = await post("/otp/verify", { email, code: await requestCode(email) });
	const { refreshToken } = (await login.json()) as { refreshToken: string };

	assert.equal((await post("/otp/request", { email })).status, 429);
	assert.equal((await post("/refresh", { refreshToken })).status, 200);

	// The way to unblock someone that README.md describes
	await sql`DELETE FROM auth_rate_limits`;
	assert.equal(await verify(email, await requestCode(email)), 200);
});

test("a limit resets when its window has passed", options, async () => {
	const email = newEmail();
	process.env["OTP_RATE_LIMIT"] = "1";
	await requestCode(email);
	assert.equal((await post("/otp/request", { email })).status, 429);
	await sql`UPDATE auth_rate_limits SET reset_at = reset_at - interval '2 days'`;
	await requestCode(email);
});

test("verify calls are limited per address, whatever the client claims", options, async () => {
	const ip = newIp();
	for (let i = 0; i < 100; i++) {
		assert.equal(await verify(newEmail(), "000000", `${newIp()}, ${ip}`), 401);
	}
	assert.equal(await verify(newEmail(), "000000", `${newIp()}, ${ip}`), 429);
	assert.equal(await verify(newEmail(), "000000"), 401);
});

test("code requests are limited per address, with IPv6 grouped by /64", options, async () => {
	process.env["OTP_IP_REQUEST_LIMIT"] = "3";
	const net = `2001:db8:${byte().toString(16)}:${byte().toString(16)}`;
	const request = async (ip: string) =>
		(await post("/otp/request", { email: newEmail() }, ip)).status;
	assert.equal(await request(`${net}::1`), 200);
	assert.equal(await request(`${net}:1:2:3:4`), 200);
	assert.equal(await request(`${net}::ffff`), 200);
	assert.equal(await request(`${net}::2`), 429);
});

test("an invalid setting keeps the default limit", options, async () => {
	for (const value of ["", "0", "-1", "unlimited"]) {
		process.env["OTP_MAX_ATTEMPTS"] = value;
		const email = newEmail();
		const code = await requestCode(email);
		for (let i = 1; i <= 5; i++) await verify(email, wrong(code, i));
		assert.equal(await verify(email, code), 401);
	}
});
