import { isTransientDbConnectionError } from '@agor/core/db';
import { Forbidden, feathers } from '@agor/core/feathers';
import { describe, expect, it } from 'vitest';
import { relayTransientDbError } from './relay-transient-db-error.js';

describe('Task database errors at the Feathers boundary', () => {
  it.each(['ECONNRESET', 'EPIPE'])(
    'relays a live %s as a retryable, secret-free verdict',
    async (code) => {
      const app = feathers();
      app.use('tasks', {
        async get() {
          throw Object.assign(new Error('Failed query: private_query'), {
            query: 'select private_query',
            parameters: ['private_parameter'],
            cause: Object.assign(new Error('reset'), { code }),
          });
        },
      });
      app.service('tasks').hooks({ around: { all: [relayTransientDbError] } });
      const error = await app
        .service('tasks')
        .get('task')
        .catch((error) => error);
      const wire = JSON.stringify(error.toJSON());
      expect(isTransientDbConnectionError(JSON.parse(wire))).toBe(true);
      expect(wire).not.toContain('private_query');
      expect(wire).not.toContain('private_parameter');
      expect(error.code).toBe(503);
    }
  );

  it('does not turn authorization refusals or provider socket failures into retry verdicts', async () => {
    for (const error of [
      new Forbidden('Access denied'),
      Object.assign(new Error('provider reset'), { code: 'ECONNRESET' }),
    ]) {
      const app = feathers();
      app.use('tasks', {
        async get() {
          throw error;
        },
      });
      app.service('tasks').hooks({ around: { all: [relayTransientDbError] } });
      await expect(app.service('tasks').get('task')).rejects.toBe(error);
      expect(isTransientDbConnectionError(error)).toBe(false);
    }
  });
});
