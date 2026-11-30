/*
 * /api/demo tests.
 * Covers returning the demo share token and the 404 when none is configured.
 */
const supertest = require("supertest")

// First fresh import of the app is slow
jest.setTimeout(15000)

const ORIGINAL_TOKEN = process.env.DEMO_SHARE_TOKEN
const mongooseInstances: { disconnect: () => Promise<void> }[] = []

// config reads DEMO_SHARE_TOKEN at import time, so load a fresh copy per case
const loadApp = (token: string | undefined) => {
  if (token === undefined) {
    delete process.env.DEMO_SHARE_TOKEN
  } else {
    process.env.DEMO_SHARE_TOKEN = token
  }
  let app
  jest.isolateModules(() => {
    app = require("../app")
    mongooseInstances.push(require("mongoose"))
  })
  return app
}

describe("GET /api/demo", () => {
  afterEach(() => {
    if (ORIGINAL_TOKEN === undefined) {
      delete process.env.DEMO_SHARE_TOKEN
    } else {
      process.env.DEMO_SHARE_TOKEN = ORIGINAL_TOKEN
    }
  })

  test("returns the configured share token", async () => {
    const res = await supertest(loadApp("abc123")).get("/api/demo")

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ token: "abc123" })
  })

  test("returns 404 when no demo is configured", async () => {
    const res = await supertest(loadApp(undefined)).get("/api/demo")

    expect(res.status).toBe(404)
  })
})

afterAll(async () => {
  await Promise.all(mongooseInstances.map((m) => m.disconnect()))
})
