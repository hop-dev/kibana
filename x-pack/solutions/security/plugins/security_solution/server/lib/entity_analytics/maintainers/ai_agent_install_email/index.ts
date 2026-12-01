/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { BulkObject, RegisterEntityMaintainerConfig } from '@kbn/entity-store/server';
import type { Entity } from '@kbn/entity-store/common/domain/definitions/entity.gen';

export const AI_AGENT_INSTALL_EMAIL_MAINTAINER_ID = 'ai_agent_install_email';
const LOG_PREFIX = `[${AI_AGENT_INSTALL_EMAIL_MAINTAINER_ID}]`;
const WRITE_CHUNK_SIZE = 1_000;
const EMAIL_PATH = 'entity.relationships.acts_on_behalf_of.raw_identifiers.user.email';

/**
 * Writes the account email onto each install row. An own Defend event that carries the email makes
 * the account row, so the install row, made only from events without it, never collects the email
 * by itself. This reads the Defend events for the install's name, host and OS user and writes the
 * emails they carry, through the store's bulk update. An install with no row (every own event had
 * the email) is not found and gets nothing.
 */
export const aiAgentInstallEmailMaintainer: RegisterEntityMaintainerConfig = {
  id: AI_AGENT_INSTALL_EMAIL_MAINTAINER_ID,
  description: 'Writes the signed-in account email onto each AI agent install row',
  interval: '5m',
  timeout: '10m',
  initialState: {},
  run: async ({ esClient, logger, status, crudClient, signal }) => {
    const { namespace } = status.metadata;
    // Spike guard: the bake-off must not touch default, nohost or gen-demo.
    if (!namespace.startsWith('gen-bake-')) {
      return status.state;
    }
    const emailsByInstall = new Map<string, Set<string>>();
    let after: Record<string, string> | undefined;
    while (!signal.aborted) {
      const result = await esClient.search({
        index: `logs-endpoint*.events.*-${namespace}`,
        ignore_unavailable: true,
        allow_no_indices: true,
        size: 0,
        query: {
          bool: {
            filter: [
              { exists: { field: 'process.ai_agent.email' } },
              { term: { 'process.ai_agent.is_descendant': false } },
            ],
          },
        },
        aggs: {
          installs: {
            composite: {
              size: 1000,
              ...(after ? { after } : {}),
              sources: [
                { name: { terms: { field: 'process.ai_agent.name' } } },
                { host: { terms: { field: 'host.id' } } },
                { user: { terms: { field: 'user.name' } } },
                { email: { terms: { field: 'process.ai_agent.email' } } },
              ],
            },
          },
        },
      });
      const agg = result.aggregations?.installs as
        | { buckets: Array<{ key: Record<string, string> }>; after_key?: Record<string, string> }
        | undefined;
      for (const { key } of agg?.buckets ?? []) {
        const id = `ai_agent:${key.name}@${key.host}@${key.user}`;
        emailsByInstall.set(
          id,
          (emailsByInstall.get(id) ?? new Set()).add(key.email.toLowerCase())
        );
      }
      after = agg?.after_key;
      if (!after || (agg?.buckets.length ?? 0) === 0) break;
    }
    if (emailsByInstall.size === 0) {
      return status.state;
    }

    const objects: BulkObject[] = [...emailsByInstall.entries()].map(([id, emails]) => ({
      type: 'ai_agent',
      doc: {
        entity: {
          id,
          relationships: {
            acts_on_behalf_of: { raw_identifiers: { user: { email: [...emails] } } },
          },
        },
      } as unknown as Entity,
    }));
    let notFound = 0;
    let failed = 0;
    for (let start = 0; start < objects.length; start += WRITE_CHUNK_SIZE) {
      const errors = await crudClient.bulkUpdateEntity({
        objects: objects.slice(start, start + WRITE_CHUNK_SIZE),
        force: true,
      });
      notFound += errors.filter((e) => e.status === 404).length;
      failed += errors.filter((e) => e.status !== 404).length;
    }
    logger.info(
      `${LOG_PREFIX} ${objects.length} installs with an email in the logs, ${notFound} have no install row, ${failed} failed (${EMAIL_PATH})`
    );
    return status.state;
  },
};
