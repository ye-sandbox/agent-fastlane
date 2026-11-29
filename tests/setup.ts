import { MockAgent, setGlobalDispatcher } from "undici";
import { afterAll, beforeAll } from "vitest";

let mockAgent: MockAgent | undefined;

export function getMockAgent(): MockAgent {
  if (!mockAgent) {
    throw new Error("Hermetic MockAgent is not initialized.");
  }
  return mockAgent;
}

beforeAll(() => {
  mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
});

afterAll(async () => {
  if (mockAgent) {
    await mockAgent.close();
    mockAgent = undefined;
  }
});
