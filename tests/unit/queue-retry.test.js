"use strict";

// A failing message must reach the dead-letter queue instead of being retried for ever.

const RabbitMQDriver = require("../../api/helpers/queue/drivers/RabbitMQDriver");
const NatsDriver = require("../../api/helpers/queue/drivers/NatsDriver");

test("RabbitMQ counts attempts across redeliveries and then dead-letters", async () => {
	const driver = new RabbitMQDriver();
	const published = [];
	driver.channel = { ack: jest.fn(), nack: jest.fn(), reject: jest.fn() };
	driver.publish = async (queue, payload, options) => { published.push({ queue, attempts: options.attempts }); };

	let message = { id: "1", queue: "q", payload: {}, headers: {}, attempts: 0 };
	for (let i = 0; i < 3; i++) {
		await driver.handleError({}, message, new Error("x"), { maxAttempts: 3, deadLetter: "q.failed" });
		message = { ...message, attempts: published.at(-1).attempts };
	}

	expect(published).toEqual([{ queue: "q", attempts: 1 }, { queue: "q", attempts: 2 }, { queue: "q.failed", attempts: 3 }]);
	expect(driver.channel.ack).toHaveBeenCalledTimes(2);
	expect(driver.channel.reject).toHaveBeenCalledTimes(1);
});

test("NATS takes the attempt count from JetStream", async () => {
	const driver = new NatsDriver();
	driver.publish = jest.fn();
	const msg = (deliveryCount) => ({ info: { deliveryCount }, nak: jest.fn(), term: jest.fn() });
	const options = { maxAttempts: 5, deadLetter: "q.failed" };

	const early = msg(2), last = msg(5);
	await driver.handleError(early, { id: "1", queue: "q", attempts: 0 }, new Error("x"), options);
	expect(early.nak).toHaveBeenCalled();
	expect(driver.publish).not.toHaveBeenCalled();

	await driver.handleError(last, { id: "1", queue: "q", attempts: 0 }, new Error("x"), options);
	expect(driver.publish.mock.calls[0][0]).toBe("q.failed");
	expect(last.term).toHaveBeenCalled();
});

test("unset queue options do not wipe out the driver defaults", () => {
	const QueueManager = require("../../api/helpers/queue/QueueManager");
	const { driver } = new QueueManager({ driver: "bullmq", attempts: undefined, prefix: undefined, backoffMs: undefined });

	expect(driver.config).toMatchObject({ attempts: 5, prefix: "lgksq", backoffMs: 1000 });
});
