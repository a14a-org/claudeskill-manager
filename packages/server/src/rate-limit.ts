/**
 * Limits on requesting and guessing login codes. Counters live in the database.
 */

import { isIP, isIPv6 } from "node:net";
import type { Context } from "hono";
import { keyedHash } from "./auth.js";
import { hitAuthRateLimit } from "./db/index.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Read a whole number from the environment. Anything else keeps the default,
 * so a typo cannot switch a limit off.
 */
const envInt = (name: string, fallback: number, min = 1): number => {
	const raw = process.env[name]?.trim() ?? "";
	const value = /^\d{1,9}$/.test(raw) ? Number(raw) : Number.NaN;
	return value >= min ? value : fallback;
};

/**
 * Wrong guesses per email are bounded by dailyRequests * maxAttempts per day.
 */
export const otpLimits = () => ({
	/** Codes per email per minute */
	minuteRequests: envInt("OTP_RATE_LIMIT", 5),
	/** Codes per email per day */
	dailyRequests: envInt("OTP_DAILY_LIMIT", 20),
	/** Tries per code */
	maxAttempts: envInt("OTP_MAX_ATTEMPTS", 5),
	/** Code requests per IP address per hour */
	ipRequests: envInt("OTP_IP_REQUEST_LIMIT", 60),
	/** Verify calls per IP address per hour */
	ipVerifies: envInt("OTP_IP_VERIFY_LIMIT", 100),
});

/**
 * Reduce an IPv6 address to its /64 network, because one customer usually gets a whole /64
 */
const normalizeIp = (ip: string): string => {
	const address = ip.replace(/^::ffff:(?=\d+\.)/i, "");
	if (!isIPv6(address)) return address;
	const [head = "", tail] = address.toLowerCase().replace(/%.*/, "").split("::");
	const start = head ? head.split(":") : [];
	const end = tail ? tail.split(":") : [];
	const zeros = tail === undefined ? 0 : Math.max(0, 8 - start.length - end.length);
	return [...start, ...Array<string>(zeros).fill("0"), ...end]
		.slice(0, 4)
		.map((group) => group.replace(/^0+(?=.)/, ""))
		.join(":");
};

/**
 * Client address. Each trusted proxy appends the address it saw to X-Forwarded-For,
 * so count from the right: everything further left can be made up by the client.
 */
export const clientIp = (c: Context): string => {
	const hops = envInt("TRUSTED_PROXY_HOPS", 1, 0);
	const forwarded = c.req.header("X-Forwarded-For")?.split(",") ?? [];
	const fromProxy = hops > 0 ? forwarded.at(-hops)?.trim() : undefined;
	if (fromProxy && isIP(fromProxy)) return normalizeIp(fromProxy);

	const socketAddress: string | undefined = c.env?.incoming?.socket?.remoteAddress;
	return socketAddress ? normalizeIp(socketAddress) : "unknown";
};

const within = async (
	name: string,
	subject: string,
	limit: number,
	windowMs: number,
): Promise<boolean> => (await hitAuthRateLimit(keyedHash(name, subject), windowMs)) <= limit;

/**
 * Count a code request. The order matters: a caller stopped by an earlier limit
 * does not use up the daily allowance of the email address.
 */
export const withinOtpRequestLimit = async (c: Context, email: string): Promise<boolean> => {
	const limits = otpLimits();
	return (
		(await within("otp-request-ip", clientIp(c), limits.ipRequests, HOUR)) &&
		(await within("otp-request-minute", email, limits.minuteRequests, MINUTE)) &&
		(await within("otp-request-day", email, limits.dailyRequests, DAY))
	);
};

/**
 * Count a verify call
 */
export const withinOtpVerifyLimit = async (c: Context): Promise<boolean> =>
	within("otp-verify-ip", clientIp(c), otpLimits().ipVerifies, HOUR);
