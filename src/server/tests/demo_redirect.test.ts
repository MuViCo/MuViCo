/*
 * /demo redirect tests.
 * Covers the permanent redirect to DEMO_URL and its absence when the variable is unset.
 */
const supertest = require("supertest")

// First fresh import of the app is slow
jest.setTimeout(15000)

const ORIGINAL_DEMO_URL = process.env.DEMO_URL
const mongooseInstances: { disconnect: () => Promise<void> }[] = []

// app reads DEMO_URL at import time, so load a fresh copy per case
const loadApp = (demoUrl: string | undefined) => {
  if (demoUrl === undefined) {
    delete process.env.DEMO_URL
  } else {
    process.env.DEMO_URL = demoUrl
  }
  let app
  jest.isolateModules(() => {
    app = require("../app")
    mongooseInstances.push(require("mongoose"))
  })
  return app
}

describe("GET /demo", () => {
  afterEach(() => {
    if (ORIGINAL_DEMO_URL === undefined) {
      delete process.env.DEMO_URL
    } else {
      process.env.DEMO_URL = ORIGINAL_DEMO_URL
    }
  })

  test("redirects permanently to DEMO_URL when set", async () => {
    const target = "https://example.com/shared/abc123"
    const res = await supertest(loadApp(target)).get("/demo")

    expect(res.status).toBe(301)
    expect(res.headers.location).toBe(target)
  })

  test("is not a redirect when DEMO_URL is unset", async () => {
    const res = await supertest(loadApp(undefined)).get("/demo")

    expect(res.status).not.toBe(301)
    expect(res.headers.location).toBeUndefined()
  })
})

afterAll(async () => {
  await Promise.all(mongooseInstances.map((m) => m.disconnect()))
})
