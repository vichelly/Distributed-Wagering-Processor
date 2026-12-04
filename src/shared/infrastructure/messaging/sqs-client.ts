import { GetQueueAttributesCommand, GetQueueUrlCommand, SQSClient } from '@aws-sdk/client-sqs';
import { TransientInfrastructureError } from '../../application/errors';

export interface SqsSettings {
  readonly region: string;
  readonly endpoint?: string | undefined;
}

export function createSqsClient(settings: SqsSettings): SQSClient {
  return new SQSClient({
    region: settings.region,
    ...(settings.endpoint ? { endpoint: settings.endpoint } : {}),
    maxAttempts: 3,
  });
}

/** Resolves queue URLs by name once and caches them; the application only knows names and the endpoint. */
export class QueueDirectory {
  private readonly urls = new Map<string, Promise<string>>();

  constructor(private readonly sqs: SQSClient) {}

  url(queueName: string): Promise<string> {
    let url = this.urls.get(queueName);
    if (!url) {
      url = this.sqs
        .send(new GetQueueUrlCommand({ QueueName: queueName }))
        .then((output) => {
          if (!output.QueueUrl) {
            throw new Error(`Queue ${queueName} has no URL`);
          }
          return output.QueueUrl;
        })
        .catch((error: unknown) => {
          this.urls.delete(queueName);
          throw new TransientInfrastructureError(`Queue ${queueName} unavailable`, 'sqs_unavailable', { cause: error });
        });
      this.urls.set(queueName, url);
    }
    return url;
  }

  /** Readiness probe: the queue answers GetQueueAttributes within `timeoutMs`. */
  async ping(queueName: string, timeoutMs: number): Promise<void> {
    const queueUrl = await this.url(queueName);
    await this.sqs.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['QueueArn'] }), {
      abortSignal: AbortSignal.timeout(timeoutMs),
    });
  }
}
