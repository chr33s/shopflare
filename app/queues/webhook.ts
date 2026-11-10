import * as shopify from "#app/shopify.server";

export async function queue(batch: MessageBatch<QueueMessage>) {
	for (const message of batch.messages) {
		const { webhook } = message.body;
		shopify.log.debug("queues/webhook", webhook.webhookId);

		switch (webhook.topic) {
			case "app/installed":
				break;

			case "app/scopes_update":
				await shopify
					.session()
					.scope(webhook.domain, (webhook.payload as { current: string[] }).current.toString());
				break;

			case "app/uninstalled":
				// NOTE: a session obtained after the uninstall (a reinstall) is kept
				await shopify.session().set(webhook.domain, null, {
					uninstalledAt: webhook.triggeredAt ? new Date(webhook.triggeredAt) : undefined,
				});
				break;

			case "customer/data_request":
			case "customer/redact":
			case "shop/redact":
				break;
		}

		message.ack();
	}
}

// NOTE: no session, access tokens are loaded at the moment of use and never queued
export interface QueueMessage {
	webhook: {
		subTopic?: string;
		triggeredAt?: string;
		apiVersion: string;
		domain: string;
		hmac: string;
		topic: string;
		webhookId: string;
		payload: unknown;
	};
}
