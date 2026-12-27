import { Mastra } from '@mastra/core/mastra';

// Mastra builds this module independently of the Express application. Do not
// import server.ts here. It starts services and initializes persistent state.
// No Mastra caller has an approved GLORIFIER identity or execution grant.
export const mastra = new Mastra({
  logger: false,
  recovery: { workflows: 'off', durableAgents: 'off' },
  server: {
    auth: {
      protected: [/.*/],
      authenticateToken: async () => null,
      authorize: async () => false,
    },
    cors: false,
    mcp: { enabled: false },
    build: { openAPIDocs: false, swaggerUI: false, apiReqLogs: false },
  },
});
