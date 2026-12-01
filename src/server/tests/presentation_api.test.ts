/*
 * Presentation API integration tests.
 * Covers presentation CRUD, cue create/update/swap flows, index/screen count updates,
 * authorization/admin access rules, shiftIndexes behavior, and MRU sorting updates.
 */
jest.mock("../utils/drive", () => ({
  ...jest.requireActual("../utils/drive"),
  getDriveFileMetadata: jest.fn(async () => ({ mimeType: "image/png" })),
  getDriveFileBuffer: jest.fn(async () => Buffer.from("drive-bytes")),
}))

const supertest = require("supertest")
const mongoose = require("mongoose")
const { Readable } = require("stream")
const { mockClient } = require("aws-sdk-client-mock")
const {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} = require("@aws-sdk/client-s3")
const { generateHash } = require("../utils/auth")
const jwt = require("jsonwebtoken")
const config = require("../utils/config")
const Presentation = require("../models/presentation")
const User = require("../models/user")

const app = require("../app")
const fs = require("fs")
const path = require("path")

const api = supertest(app)
const S3Mock = mockClient(S3Client)

let authHeader: any
let testPresentationId: any

const mockImageBuffer = fs.readFileSync(path.join(__dirname, "mock_image.png"))
const mockAudioBuffer = Buffer.from("mock-audio")

// Increase the test timeout to 15 seconds since many of them are slow
jest.setTimeout(15000)

describe("test presentation", () => {
  beforeEach(async () => {
    S3Mock.reset()
    S3Mock.on(PutObjectCommand).resolves({})
    S3Mock.on(DeleteObjectCommand).resolves({})
    S3Mock.on(HeadObjectCommand).resolves({
      ContentType: "image/png",
      ContentLength: mockImageBuffer.length,
    })
    await User.deleteMany({})
    await Presentation.deleteMany({})
    await api
      .post("/api/signup")
      .send({ username: "testuser", password: "testpassword" })

    const response = await api
      .post("/api/login")
      .send({ username: "testuser", password: "testpassword" })

    authHeader = `Bearer ${response.body.token}`

    await api
      .post("/api/home")
      .set("Authorization", authHeader)
      .send({ name: "Test presentation", screenCount: 4 })
    const presentation = await Presentation.findOne({
      name: "Test presentation",
    })

    if (!presentation) {
      throw new Error(
        "Error in beforeEach: Test presentation not found after creation"
      )
    }

    testPresentationId = presentation._id
  })

  const createCue = async (index: any, cueName: any, screen: any) => {
    if (!testPresentationId) {
      throw new Error("Error in createCue: testPresentationId is undefined")
    }

    const url = `/api/presentation/${testPresentationId}`

    const request = api
      .put(url)
      .set("Authorization", authHeader)
      .attach("image", mockImageBuffer, "mock_image.png")
      .field("index", index)
      .field("cueName", cueName)
      .field("screen", screen)
      .field("fileName", "")

    const response = await request

    return response
  }

  const createAudioCue = async (index: any, cueName: any, screen: any) => {
    if (!testPresentationId) {
      throw new Error(
        "Error in createAudioCue: testPresentationId is undefined"
      )
    }

    const url = `/api/presentation/${testPresentationId}`

    const response = await api
      .put(url)
      .set("Authorization", authHeader)
      .attach("image", mockAudioBuffer, {
        filename: "mock_audio.mp3",
        contentType: "audio/mpeg",
      })
      .field("index", index)
      .field("cueName", cueName)
      .field("screen", screen)
      .field("fileName", "")

    return response
  }

  const setIndexCount = async (id: any, indexCount: any) => {
    if (!testPresentationId) {
      throw new Error("Error in setIndexCount: testPresentationId is undefined")
    }

    const url = `/api/presentation/${id}/indexCount`

    const response = await api
      .put(url)
      .set("Authorization", authHeader)
      .send({ id: id, indexCount: indexCount })

    return response
  }

  describe("GET /api/presentation/:id", () => {
    test("presentation is returned as json when using amazon s3", async () => {
      await api
        .get(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .expect(200)
        .expect("Content-Type", /application\/json/)
    })
    test("presentation is returned as json when using google drive", async () => {
      const user = await User.findOne({
        username: "testuser",
      })
      user.driveToken = "test-drive-token"
      await user.save()

      await api
        .get(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .expect(200)
        .expect("Content-Type", /application\/json/)
    })

    test("legacy cues are returned with layered timeline defaults", async () => {
      await Presentation.collection.updateOne(
        { _id: testPresentationId },
        {
          $set: {
            cues: [
              {
                _id: new mongoose.Types.ObjectId(),
                index: 0,
                screen: 1,
                name: "Legacy cue",
              },
            ],
          },
        }
      )

      const response = await api
        .get(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .expect(200)

      expect(response.body.cues[0]).toEqual(
        expect.objectContaining({
          cueType: "visual",
          layer: 0,
          opacity: 1,
          continuePlayback: false,
        })
      )
    })
  })

  describe("Score documents", () => {
    const imslpUrl =
      "https://imslp.org/wiki/Special:ImagefromIndex/939945/apano-stin-triantafyllia.pdf"

    const importScore = () =>
      api
        .post(`/api/presentation/${testPresentationId}/scores/import`)
        .set("Authorization", authHeader)
        .send({
          title: "Apano stin Triantafyllia.pdf",
          sourceUrl: imslpUrl,
          imslpId: "IMSLP939945",
          pageCount: 12,
        })

    test("imports IMSLP score metadata", async () => {
      const response = await importScore().expect(201)

      expect(response.body.title).toBe("Apano stin Triantafyllia.pdf")
      expect(response.body.source).toBe("imslp")
      expect(response.body.sourceUrl).toBe(imslpUrl)
      expect(response.body.imslpId).toBe("IMSLP939945")
      expect(response.body.pageCount).toBe(12)
      expect(response.body.file.type).toBe("application/pdf")
    })

    test("rejects non-PDF score uploads", async () => {
      const response = await api
        .post(`/api/presentation/${testPresentationId}/scores/upload`)
        .set("Authorization", authHeader)
        .attach("score", mockImageBuffer, {
          filename: "mock_image.png",
          contentType: "image/png",
        })
        .field("title", "Not a score")
        .expect(400)

      expect(response.body.error).toBe("Only PDF scores are allowed")
    })

    test("streams S3 score PDFs through the application route", async () => {
      const presentation = await Presentation.findById(testPresentationId)
      presentation.scores.push({
        title: "Inline Score",
        source: "upload",
        file: {
          id: "score-file-1",
          name: 'inline "score".pdf',
          type: "application/pdf",
        },
      })
      await presentation.save()

      const score = presentation.scores[0]
      S3Mock.on(GetObjectCommand).resolves({
        Body: Readable.from([Buffer.from("%PDF")]),
        ContentType: "application/pdf",
        ContentLength: 4,
      })

      const response = await api
        .get(`/api/presentation/${testPresentationId}/scores/${score._id}/file`)
        .set("Authorization", authHeader)
        .expect(200)

      expect(response.headers["content-type"]).toMatch(/application\/pdf/)
      expect(response.headers["content-disposition"]).toContain(
        'inline; filename="inline _score_.pdf"'
      )
      expect(response.headers["cache-control"]).toBe("private, max-age=300")
      expect(response.headers["content-length"]).toBe("4")
      expect(S3Mock.commandCalls(GetObjectCommand)).toHaveLength(1)
    })

    test("returns 404 when streaming an unknown score", async () => {
      const response = await api
        .get(
          `/api/presentation/${testPresentationId}/scores/${new mongoose.Types.ObjectId()}/file`
        )
        .set("Authorization", authHeader)
        .expect(404)

      expect(response.body.error).toBe("Score not found")
    })

    test("returns 404 when the S3 object has no readable body", async () => {
      const presentation = await Presentation.findById(testPresentationId)
      presentation.scores.push({
        title: "Empty Score",
        source: "upload",
        file: {
          id: "score-file-2",
          name: "empty.pdf",
          type: "application/pdf",
        },
      })
      await presentation.save()
      S3Mock.on(GetObjectCommand).resolves({})

      const response = await api
        .get(
          `/api/presentation/${testPresentationId}/scores/${presentation.scores[0]._id}/file`
        )
        .set("Authorization", authHeader)
        .expect(404)

      expect(response.body.error).toBe("Score file not found")
    })

    test("returns 404 when a score has no S3 file id", async () => {
      const presentation = await Presentation.findById(testPresentationId)
      presentation.scores.push({
        title: "External Score",
        source: "imslp",
        sourceUrl: imslpUrl,
        file: {
          name: "external-score.pdf",
          type: "application/pdf",
        },
      })
      await presentation.save()

      const score = presentation.scores[0]
      const response = await api
        .get(`/api/presentation/${testPresentationId}/scores/${score._id}/file`)
        .set("Authorization", authHeader)
        .expect(404)

      expect(response.body.error).toBe("Score file not found")
      expect(S3Mock.commandCalls(GetObjectCommand)).toHaveLength(0)
    })

    test("adds, updates and deletes score markers", async () => {
      const scoreResponse = await importScore().expect(201)
      const scoreId = scoreResponse.body._id

      const createMarkerResponse = await api
        .post(
          `/api/presentation/${testPresentationId}/scores/${scoreId}/markers`
        )
        .set("Authorization", authHeader)
        .send({
          page: 3,
          frameIndex: 2,
          measureLabel: "m. 12",
          note: "Rehearsal B",
          rect: { x: 0.1, y: 0.2, width: 0.6, height: 0.1 },
        })
        .expect(201)

      expect(createMarkerResponse.body.page).toBe(3)
      expect(createMarkerResponse.body.frameIndex).toBe(2)
      expect(createMarkerResponse.body.measureLabel).toBe("m. 12")

      const markerId = createMarkerResponse.body._id

      const updateMarkerResponse = await api
        .put(
          `/api/presentation/${testPresentationId}/scores/${scoreId}/markers/${markerId}`
        )
        .set("Authorization", authHeader)
        .send({
          page: 4,
          frameIndex: 3,
          measureLabel: "m. 16",
        })
        .expect(200)

      expect(updateMarkerResponse.body.page).toBe(4)
      expect(updateMarkerResponse.body.frameIndex).toBe(3)
      expect(updateMarkerResponse.body.measureLabel).toBe("m. 16")

      await api
        .delete(
          `/api/presentation/${testPresentationId}/scores/${scoreId}/markers/${markerId}`
        )
        .set("Authorization", authHeader)
        .expect(204)

      const presentation = await Presentation.findById(testPresentationId)
      const score = presentation.scores.id(scoreId)
      expect(score.markers).toHaveLength(0)
    })

    test("rejects markers outside the timeline", async () => {
      const scoreResponse = await importScore().expect(201)
      const scoreId = scoreResponse.body._id

      const response = await api
        .post(
          `/api/presentation/${testPresentationId}/scores/${scoreId}/markers`
        )
        .set("Authorization", authHeader)
        .send({ page: 1, frameIndex: 10 })
        .expect(400)

      expect(response.body.error).toBe(
        "marker frameIndex must be between 0 and 4"
      )
    })
  })

  describe("DELETE", () => {
    test(" /api/presentation/:id", async () => {
      await api
        .delete(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .expect(204)
    })
  })

  describe("DELETE /api/presentation/:id/:cueId", () => {
    test("deletes an existing cue", async () => {
      const created = await createCue(1, "Test Cue", 2)
      const cueId = created.body.cues[0]._id

      await api
        .delete(`/api/presentation/${testPresentationId}/${cueId}`)
        .set("Authorization", authHeader)
        .expect(200)

      const presentation = await Presentation.findById(testPresentationId)
      expect(presentation.cues).toHaveLength(0)
    })

    test("returns 404 if cue id is not found", async () => {
      const response = await api
        .delete(
          `/api/presentation/${testPresentationId}/000000000000000000000000`
        )
        .set("Authorization", authHeader)

      expect(response.status).toBe(404)
      expect(response.body.error).toBe("Cue not found")
    })
  })

  describe("Test error handling", () => {
    it("GET /api/presentation/:id with no user should return 401", async () => {
      const response = await api.get(
        "/api/presentation/000000000000000000000000"
      )

      expect(response.status).toBe(401)
    })

    it("GET /api/presentation/:id with invalid ID should return 404", async () => {
      global.console = { ...console, error: jest.fn() }
      const response = await api
        .get("/api/presentation/000000000000000000000000")
        .set("Authorization", authHeader)

      expect(response.status).toBe(404)
    })

    it("GET /api/presentation/:id with invalid path should return 400", async () => {
      const response = await api
        .get("/api/presentation/invalid-id-format")
        .set("Authorization", authHeader)

      expect(response.status).toBe(400)
      expect(response.body.error).toBe("malformatted id")
    })

    it("DELETE /api/presentation/:id with invalid ID should return 404", async () => {
      const response = await api
        .delete("/api/presentation/000000000000000000000000")
        .set("Authorization", authHeader)

      expect(response.status).toBe(404)
      expect(response.body.error).toBe("presentation not found")
    })

    it("PUT /api/presentation/:id with missing required fields should return 400", async () => {
      const response = await api
        .put("/api/presentation/:id")
        .set("Authorization", authHeader)

      expect(response.status).toBe(400)
    })
  })

  describe("PUT /api/presentation/:id", () => {
    const validCases = [
      [0, 1],
      [2, 2],
      [4, 4],
    ]

    test.each(validCases)(
      "creates cue with valid data (index=%i, screen=%i)",
      async (index, screen) => {
        const response = await createCue(index, "Test Cue", screen)
        expect(response.status).toBe(200)
      }
    )

    test("creates cue with explicit color", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .field("index", 2)
        .field("cueName", "Color Cue")
        .field("screen", 2)
        .field("color", "#ff69b4")
        .expect(200)

      const createdCue = response.body.cues.find(
        (cue: any) => cue.name === "Color Cue"
      )
      expect(createdCue).toBeDefined()
      expect(createdCue.color).toBe("#ff69b4")
    })

    test("creates cue with explicit opacity", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .field("index", 2)
        .field("cueName", "Opacity Cue")
        .field("screen", 2)
        .field("opacity", "0.45")
        .expect(200)

      const createdCue = response.body.cues.find(
        (cue: any) => cue.name === "Opacity Cue"
      )
      expect(createdCue).toBeDefined()
      expect(createdCue.opacity).toBe(0.45)
    })

    test("creates audio cue with continuous playback", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .attach("image", mockAudioBuffer, {
          filename: "mock_audio.mp3",
          contentType: "audio/mpeg",
        })
        .field("index", 2)
        .field("cueName", "Continuous Audio")
        .field("screen", 5)
        .field("continuePlayback", "true")
        .expect(200)

      const createdCue = response.body.cues.find(
        (cue: any) => cue.name === "Continuous Audio"
      )
      expect(createdCue).toBeDefined()
      expect(createdCue.continuePlayback).toBe(true)
    })

    test("creates color-only cue with empty name", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .field("index", 1)
        .field("cueName", "")
        .field("screen", 2)
        .field("color", "#ff69b4")
        .expect(200)

      const createdCue = response.body.cues.find(
        (cue: any) => cue.index === 1 && cue.screen === 2
      )
      expect(createdCue).toBeDefined()
      expect(createdCue.name).toBe("")
      expect(createdCue.color).toBe("#ff69b4")
    })

    test("creates cue with default color when color is missing", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .field("index", 3)
        .field("cueName", "Default Color Cue")
        .field("screen", 2)
        .expect(200)

      const createdCue = response.body.cues.find(
        (cue: any) => cue.name === "Default Color Cue"
      )
      expect(createdCue).toBeDefined()
      expect(createdCue.color).toBe("#000000")
    })

    const invalidCases = [
      [-1, 1, "Invalid cue index: -1. Index must be between 0 and 100."],
      [101, 4, "Invalid cue index: 101. Index must be between 0 and 100."],
      [0, 0, "Invalid cue screen: 0. Screen must be between 1 and 5."],
      [1, 6, "Invalid cue screen: 6. Screen must be between 1 and 5."],
    ]

    test.each(invalidCases)(
      "throws error with invalid data (index=%i, screen=%i)",
      async (index, screen, error) => {
        const res = await createCue(index, "Test Cue", screen)
        expect(res.status).toBe(400)
        expect(res.body.error).toBe(error)
      }
    )

    test("throws error with missing fields", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .field("index", "1")
        .field("fileName", "")
        .expect(400)

      expect(response.body.error).toBe("Missing required fields")
    })

    test("throws error with invalid opacity", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .field("index", 1)
        .field("cueName", "Bad Opacity Cue")
        .field("screen", 2)
        .field("opacity", "1.5")
        .expect(400)

      expect(response.body.error).toBe(
        "Invalid opacity. Opacity must be a number between 0 and 1."
      )
    })

    test("throws error with invalid layer", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .field("index", 1)
        .field("cueName", "Bad Layer Cue")
        .field("screen", 2)
        .field("layer", "3")
        .expect(400)

      expect(response.body.error).toBe(
        "Invalid layer: 3. Layer must be between 0 and 2."
      )
    })

    test("throws error when a cue already exists at the same index, screen and layer", async () => {
      await createCue(1, "First Cue", 2)

      const response = await api
        .put(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .field("index", 1)
        .field("cueName", "Second Cue")
        .field("screen", 2)
        .field("layer", "0")
        .field("color", "#ff69b4")
        .expect(400)

      expect(response.body.error).toBe(
        "A cue with the same index, screen and layer already exists."
      )
    })

    test("allows a cue on a different layer at the same index and screen", async () => {
      await createCue(1, "First Cue", 2)

      const response = await api
        .put(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .field("index", 1)
        .field("cueName", "Layered Cue")
        .field("screen", 2)
        .field("layer", "1")
        .field("color", "#ff69b4")
        .expect(200)

      const createdCue = response.body.cues.find(
        (cue: any) => cue.name === "Layered Cue"
      )
      expect(createdCue).toBeDefined()
      expect(createdCue.layer).toBe(1)
    })
  })

  describe("PUT /api/presentation/:id/:cueId", () => {
    let testCueId: any

    beforeEach(async () => {
      const response = await createCue(1, "Test Cue", 2)
      testCueId = response.body.cues[0]._id
    })

    const validCases = [
      [0, 1],
      [3, 2],
      [4, 4],
    ]

    test.each(validCases)(
      "updates cue with valid data (index=%i, screen=%i)",
      async (index, screen) => {
        await api
          .put(`/api/presentation/${testPresentationId}/${testCueId}`)
          .set("Authorization", authHeader)
          .field("index", index)
          .field("cueName", "Updated Test Cue")
          .field("screen", screen)
          .field("fileName", "")
          .expect(200)
      }
    )

    test("updates cue color when color is provided", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/${testCueId}`)
        .set("Authorization", authHeader)
        .field("index", 1)
        .field("cueName", "Updated Test Cue")
        .field("screen", 2)
        .field("color", "#4b0082")
        .expect(200)

      expect(response.body.color).toBe("#4b0082")
    })

    test("updates cue opacity when opacity is provided", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/${testCueId}`)
        .set("Authorization", authHeader)
        .field("index", 1)
        .field("cueName", "Updated Test Cue")
        .field("screen", 2)
        .field("opacity", "0.35")
        .expect(200)

      expect(response.body.opacity).toBe(0.35)
    })

    test("updates continuous playback when provided", async () => {
      const createResponse = await createAudioCue(2, "Audio Cue", 5)
      const audioCue = createResponse.body.cues.find(
        (cue: any) => cue.name === "Audio Cue"
      )

      const response = await api
        .put(`/api/presentation/${testPresentationId}/${audioCue._id}`)
        .set("Authorization", authHeader)
        .field("index", 2)
        .field("cueName", "Updated Audio Cue")
        .field("screen", 5)
        .field("continuePlayback", "true")
        .expect(200)

      expect(response.body.continuePlayback).toBe(true)
    })

    test("updates color-only cue with empty name", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/${testCueId}`)
        .set("Authorization", authHeader)
        .field("index", 1)
        .field("cueName", "")
        .field("screen", 2)
        .field("color", "#4b0082")
        .field("image", "null")
        .expect(200)

      expect(response.body.name).toBe("")
      expect(response.body.color).toBe("#4b0082")
    })

    test("updates cue with fallback color when color is missing", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/${testCueId}`)
        .set("Authorization", authHeader)
        .field("index", 1)
        .field("cueName", "Updated Test Cue")
        .field("screen", 2)
        .expect(200)

      expect(response.body.color).toBe("#fded11")
    })

    const invalidCases = [
      [-1, 1, "Invalid cue index: -1. Index must be between 0 and 4."],
      [5, 4, "Invalid cue index: 5. Index must be between 0 and 4."],
      [0, 0, "Invalid cue screen: 0. Screen must be between 1 and 5."],
      [0, 6, "Invalid cue screen: 6. Screen must be between 1 and 5."],
    ]

    test.each(invalidCases)(
      "throws error with invalid data (index=%i, screen=%i)",
      async (index, screen, error) => {
        const response = await api
          .put(`/api/presentation/${testPresentationId}/${testCueId}`)
          .set("Authorization", authHeader)
          .field("index", index)
          .field("cueName", "Updated Test Cue")
          .field("screen", screen)
          .field("fileName", "")
          .expect(400)

        expect(response.body.error).toBe(error)
      }
    )

    test("throws error with missing fields", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/${testCueId}`)
        .set("Authorization", authHeader)
        .field("index", "1")
        .field("fileName", "")
        .expect(400)

      expect(response.body.error).toBe("Missing required fields")
    })

    test("throws error with invalid opacity", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/${testCueId}`)
        .set("Authorization", authHeader)
        .field("index", 1)
        .field("cueName", "Updated Test Cue")
        .field("screen", 2)
        .field("opacity", "-0.2")
        .expect(400)

      expect(response.body.error).toBe(
        "Invalid opacity. Opacity must be a number between 0 and 1."
      )
    })

    test("throws error with invalid layer", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/${testCueId}`)
        .set("Authorization", authHeader)
        .field("index", 1)
        .field("cueName", "Updated Test Cue")
        .field("screen", 2)
        .field("layer", "3")
        .expect(400)

      expect(response.body.error).toBe(
        "Invalid layer: 3. Layer must be between 0 and 2."
      )
    })

    test("throws error when moving a cue onto an already occupied index, screen and layer", async () => {
      await createCue(2, "Other Cue", 2)

      const response = await api
        .put(`/api/presentation/${testPresentationId}/${testCueId}`)
        .set("Authorization", authHeader)
        .field("index", 2)
        .field("cueName", "Updated Test Cue")
        .field("screen", 2)
        .field("layer", "0")
        .expect(400)

      expect(response.body.error).toBe(
        "A cue with the same index, screen and layer already exists."
      )
    })

    test("allows moving a cue onto a different layer at an occupied index and screen", async () => {
      await createCue(2, "Other Cue", 2)

      const response = await api
        .put(`/api/presentation/${testPresentationId}/${testCueId}`)
        .set("Authorization", authHeader)
        .field("index", 2)
        .field("cueName", "Updated Test Cue")
        .field("screen", 2)
        .field("layer", "1")
        .expect(200)

      expect(response.body.layer).toBe(1)
    })
  })

  describe("PUT /api/presentation/:id/swapCues", () => {
    let firstCueId: any
    let secondCueId: any

    beforeEach(async () => {
      await createCue(0, "Swap Cue 1", 1)
      await createCue(1, "Swap Cue 2", 1)

      const presentation = await Presentation.findById(testPresentationId)
      const firstCue = presentation.cues.find(
        (cue: any) => cue.name === "Swap Cue 1"
      )
      const secondCue = presentation.cues.find(
        (cue: any) => cue.name === "Swap Cue 2"
      )

      firstCueId = firstCue._id.toString()
      secondCueId = secondCue._id.toString()
    })

    test("swaps cues successfully", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/swapCues`)
        .set("Authorization", authHeader)
        .send({
          firstCueId,
          secondCueId,
          firstIndex: 1,
          firstScreen: 1,
          secondIndex: 0,
          secondScreen: 1,
        })
        .expect(200)

      expect(response.body.firstCue).toBeDefined()
      expect(response.body.secondCue).toBeDefined()
      expect(response.body.firstCue.index).toBe(1)
      expect(response.body.firstCue.screen).toBe(1)
      expect(response.body.secondCue.index).toBe(0)
      expect(response.body.secondCue.screen).toBe(1)

      const updatedPresentation =
        await Presentation.findById(testPresentationId)
      const updatedFirstCue = updatedPresentation.cues.id(firstCueId)
      const updatedSecondCue = updatedPresentation.cues.id(secondCueId)

      expect(updatedFirstCue.index).toBe(1)
      expect(updatedFirstCue.screen).toBe(1)
      expect(updatedSecondCue.index).toBe(0)
      expect(updatedSecondCue.screen).toBe(1)
    })

    test("rejects swap with an out-of-range target layer", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/swapCues`)
        .set("Authorization", authHeader)
        .send({
          firstCueId,
          secondCueId,
          firstIndex: 1,
          firstScreen: 1,
          firstLayer: 3,
          secondIndex: 0,
          secondScreen: 1,
          secondLayer: 0,
        })
        .expect(400)

      expect(response.body.error).toBe("Invalid swap target layer")
    })

    test("rejects decimal swap coordinates", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/swapCues`)
        .set("Authorization", authHeader)
        .send({
          firstCueId,
          secondCueId,
          firstIndex: 1.5,
          firstScreen: 1,
          secondIndex: 0,
          secondScreen: 1,
        })
        .expect(400)

      expect(response.body.error).toBe(
        "Swap coordinates and layers must be integers"
      )
    })

    test("rejects swap when target position has third cue conflict", async () => {
      await createCue(2, "Third Cue", 1)

      const response = await api
        .put(`/api/presentation/${testPresentationId}/swapCues`)
        .set("Authorization", authHeader)
        .send({
          firstCueId,
          secondCueId,
          firstIndex: 2,
          firstScreen: 1,
          secondIndex: 0,
          secondScreen: 1,
        })
        .expect(400)

      expect(response.body.error).toBe(
        "Swap target position is already occupied by another cue."
      )
    })

    test("rejects swap when cue types do not match target screens", async () => {
      await Presentation.findByIdAndUpdate(
        testPresentationId,
        {
          screenCount: 4,
        },
        { new: true }
      )

      const deleteResponse = await Presentation.findById(testPresentationId)
      deleteResponse.cues = []
      await deleteResponse.save()

      await createCue(0, "Visual Cue", 1)
      await createAudioCue(0, "Audio Cue", 5)

      const presentation = await Presentation.findById(testPresentationId)
      const visualCue = presentation.cues.find(
        (cue: any) => cue.name === "Visual Cue"
      )
      const audioCue = presentation.cues.find(
        (cue: any) => cue.name === "Audio Cue"
      )

      const response = await api
        .put(`/api/presentation/${testPresentationId}/swapCues`)
        .set("Authorization", authHeader)
        .send({
          firstCueId: visualCue._id.toString(),
          secondCueId: audioCue._id.toString(),
          firstIndex: 0,
          firstScreen: 5,
          secondIndex: 0,
          secondScreen: 1,
        })
        .expect(400)

      expect(response.body.error).toBe(
        "Cue type does not match swap target screen"
      )
    })
  })

  describe("PUT /api/presentation/:id/indexCount", () => {
    const validCases = [1, 5, 10, 100]

    test.each(validCases)(
      "updates indexCount with valid count %i",
      async (indexCount) => {
        const response = await setIndexCount(testPresentationId, indexCount)
        expect(response.status).toBe(200)
      }
    )

    const invalidCases = [
      [0, "indexCount must be between 1 and 101"],
      [102, "indexCount must be between 1 and 101"],
      ["asdf", "indexCount must be a number"],
    ]

    test.each(invalidCases)(
      "throws error with invalid index count %s",
      async (indexCount, error) => {
        const response = await setIndexCount(testPresentationId, indexCount)
        expect(response.status).toBe(400)
        expect(response.body.error).toBe(error)
      }
    )

    test("throws 400 with missing id", async () => {
      const response = await setIndexCount(null, 5)
      expect(response.status).toBe(400)
      expect(response.body.error).toBe("malformatted id")
    })
  })

  describe("PUT /api/presentation/:id/outputAspectRatio", () => {
    beforeEach(async () => {
      const user = await User.findOne({ username: "testuser" })
      if (!user) {
        throw new Error("Test user not found in aspect ratio tests")
      }

      const presentation = new Presentation({
        name: "Aspect Ratio Test Presentation",
        user: user._id,
        screenCount: 1,
      })
      await presentation.save()
      testPresentationId = presentation._id
    })

    test("Should default to 16:9 when never set", async () => {
      const presentation = await Presentation.findById(testPresentationId)
      expect(presentation.outputAspectRatio).toBe("16:9")
    })

    test("Should store a valid ratio", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/outputAspectRatio`)
        .set("Authorization", authHeader)
        .send({ outputAspectRatio: "4:3" })
        .expect(200)

      expect(response.body.outputAspectRatio).toBe("4:3")

      const updated = await Presentation.findById(testPresentationId)
      expect(updated.outputAspectRatio).toBe("4:3")
    })

    test("Should store a per-screen override without touching the fallback", async () => {
      await api
        .put(`/api/presentation/${testPresentationId}/outputAspectRatio`)
        .set("Authorization", authHeader)
        .send({ outputAspectRatio: "4:3", screen: 1 })
        .expect(200)

      const updated = await Presentation.findById(testPresentationId)
      expect(updated.outputAspectRatio).toBe("16:9")
      expect(updated.screenAspectRatios.get("1")).toBe("4:3")
    })

    test("Should clear per-screen overrides when applying to all", async () => {
      await api
        .put(`/api/presentation/${testPresentationId}/outputAspectRatio`)
        .set("Authorization", authHeader)
        .send({ outputAspectRatio: "4:3", screen: 1 })
        .expect(200)

      const response = await api
        .put(`/api/presentation/${testPresentationId}/outputAspectRatio`)
        .set("Authorization", authHeader)
        .send({ outputAspectRatio: "21:9" })
        .expect(200)

      expect(response.body.outputAspectRatio).toBe("21:9")
      expect(response.body.screenAspectRatios).toEqual({})

      const updated = await Presentation.findById(testPresentationId)
      expect(updated.screenAspectRatios).toBeUndefined()
    })

    test("Should reject a screen number outside the presentation", async () => {
      for (const screen of [0, 2, -1, 1.5, "x"]) {
        await api
          .put(`/api/presentation/${testPresentationId}/outputAspectRatio`)
          .set("Authorization", authHeader)
          .send({ outputAspectRatio: "4:3", screen })
          .expect(400)
      }

      const updated = await Presentation.findById(testPresentationId)
      expect(updated.screenAspectRatios).toBeUndefined()
    })

    test("Should reject a malformed ratio and leave the stored one alone", async () => {
      for (const outputAspectRatio of ["16/9", "0:9", "16:0", "-16:9", 1.77]) {
        await api
          .put(`/api/presentation/${testPresentationId}/outputAspectRatio`)
          .set("Authorization", authHeader)
          .send({ outputAspectRatio })
          .expect(400)
      }

      const updated = await Presentation.findById(testPresentationId)
      expect(updated.outputAspectRatio).toBe("16:9")
    })
  })

  describe("PUT /api/presentation/:id/screenCount", () => {
    beforeEach(async () => {
      const user = await User.findOne({ username: "testuser" })
      if (!user) {
        throw new Error("Test user not found in screen count tests")
      }

      const presentation = new Presentation({
        name: "Screen Count Test Presentation",
        user: user._id,
        screenCount: 3,
        cues: [
          { screen: 1, index: 1, name: "Element 1-1" },
          { screen: 1, index: 2, name: "Element 1-2" },
          { screen: 2, index: 1, name: "Element 2-1" },
          { screen: 3, index: 1, name: "Element 3-1" },
          { screen: 3, index: 2, name: "Element 3-2" },
          { screen: 3, index: 3, name: "Element 3-3" },
        ],
      })
      await presentation.save()
      testPresentationId = presentation._id
    })

    test("Should increase screen count and add initial elements", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/screenCount`)
        .set("Authorization", authHeader)
        .send({ screenCount: 4 })
        .expect(200)

      expect(response.body.screenCount).toBe(4)
      expect(response.body.removedCuesCount).toBe(0)

      // Verify the presentation was updated
      const updatedPresentation =
        await Presentation.findById(testPresentationId)
      expect(updatedPresentation.screenCount).toBe(4)

      // Check that the presentation has the same number of cues (no automatic new cues added)
      expect(updatedPresentation.cues.length).toBe(6)
    })

    test("Should drop shapes declared for screens that no longer exist", async () => {
      await api
        .put(`/api/presentation/${testPresentationId}/outputAspectRatio`)
        .set("Authorization", authHeader)
        .send({ outputAspectRatio: "4:3", screen: 1 })
        .expect(200)
      await api
        .put(`/api/presentation/${testPresentationId}/outputAspectRatio`)
        .set("Authorization", authHeader)
        .send({ outputAspectRatio: "1:1", screen: 3 })
        .expect(200)

      await api
        .put(`/api/presentation/${testPresentationId}/screenCount`)
        .set("Authorization", authHeader)
        .send({ screenCount: 2 })
        .expect(200)

      const updated = await Presentation.findById(testPresentationId)
      expect(updated.screenAspectRatios.get("1")).toBe("4:3")
      expect(updated.screenAspectRatios.get("3")).toBeUndefined()

      updated.name = "Renamed after shrinking"
      await expect(updated.save()).resolves.toBeDefined()
    })

    test("Should decrease screen count and remove cues from removed screens", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/screenCount`)
        .set("Authorization", authHeader)
        .send({ screenCount: 2 })
        .expect(200)

      expect(response.body.screenCount).toBe(2)
      expect(response.body.removedCuesCount).toBe(3)

      const updatedPresentation =
        await Presentation.findById(testPresentationId)
      expect(updatedPresentation.screenCount).toBe(2)

      const screen3Cues = updatedPresentation.cues.filter(
        (cue: any) => cue.screen === 3
      )
      expect(screen3Cues.length).toBe(0)

      const remainingCues = updatedPresentation.cues
      expect(remainingCues.filter((cue: any) => cue.screen === 1).length).toBe(
        2
      )
      expect(remainingCues.filter((cue: any) => cue.screen === 2).length).toBe(
        1
      )
    })

    test("Should not delete audio cues when decreasing screen count", async () => {
      await Presentation.findByIdAndUpdate(testPresentationId, {
        $push: {
          cues: { cueType: "audio", screen: 4, index: 1, name: "Audio 1" },
        },
      })

      const response = await api
        .put(`/api/presentation/${testPresentationId}/screenCount`)
        .set("Authorization", authHeader)
        .send({ screenCount: 2 })
        .expect(200)

      expect(response.body.screenCount).toBe(2)

      const updatedPresentation =
        await Presentation.findById(testPresentationId)
      const audioCues = updatedPresentation.cues.filter(
        (cue: any) => cue.cueType === "audio"
      )
      expect(audioCues.length).toBe(1)
    })

    test("Should reposition the audio cue to the new audio row when decreasing screen count", async () => {
      await Presentation.findByIdAndUpdate(testPresentationId, {
        $push: {
          cues: { cueType: "audio", screen: 4, index: 1, name: "Audio 1" },
        },
      })

      await api
        .put(`/api/presentation/${testPresentationId}/screenCount`)
        .set("Authorization", authHeader)
        .send({ screenCount: 2 })
        .expect(200)

      const updatedPresentation =
        await Presentation.findById(testPresentationId)
      const audioCue = updatedPresentation.cues.find(
        (cue: any) => cue.cueType === "audio"
      )
      expect(audioCue.screen).toBe(3)
    })

    test("Should reposition the audio cue to the new audio row when increasing screen count", async () => {
      await Presentation.findByIdAndUpdate(testPresentationId, {
        $push: {
          cues: { cueType: "audio", screen: 4, index: 1, name: "Audio 1" },
        },
      })

      await api
        .put(`/api/presentation/${testPresentationId}/screenCount`)
        .set("Authorization", authHeader)
        .send({ screenCount: 4 })
        .expect(200)

      const updatedPresentation =
        await Presentation.findById(testPresentationId)
      const audioCue = updatedPresentation.cues.find(
        (cue: any) => cue.cueType === "audio"
      )
      expect(audioCue.screen).toBe(5)
    })

    test("Should reject invalid screen count (too low)", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/screenCount`)
        .set("Authorization", authHeader)
        .send({ screenCount: 0 })
        .expect(400)

      expect(response.body.error).toBe("screenCount must be between 1 and 8")
    })

    test("Should reject invalid screen count (too high)", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/screenCount`)
        .set("Authorization", authHeader)
        .send({ screenCount: 9 })
        .expect(400)

      expect(response.body.error).toBe("screenCount must be between 1 and 8")
    })

    test("Should accept non-integer screen count (API converts to integer)", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/screenCount`)
        .set("Authorization", authHeader)
        .send({ screenCount: 2.2 })
        .expect(200)

      expect(response.body.screenCount).toBe(2)
    })

    test("Should reject missing screen count", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/screenCount`)
        .set("Authorization", authHeader)
        .send({})
        .expect(400)

      expect(response.body.error).toBe("screenCount must be a number")
    })

    test("Should handle setting same screen count (no change)", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/screenCount`)
        .set("Authorization", authHeader)
        .send({ screenCount: 3 })
        .expect(200)

      expect(response.body.screenCount).toBe(3)
      expect(response.body.removedCuesCount).toBe(0)

      const updatedPresentation =
        await Presentation.findById(testPresentationId)
      expect(updatedPresentation.cues.length).toBe(6) // Original count
    })

    test("Should not work without authorization", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/screenCount`)
        .send({ screenCount: 2 })
        .expect(401)

      expect(response.body.error).toBe("authentication required")
    })

    test("Should reject access to non-existent presentation", async () => {
      const fakeId = new mongoose.Types.ObjectId()
      const response = await api
        .put(`/api/presentation/${fakeId}/screenCount`)
        .set("Authorization", authHeader)
        .send({ screenCount: 2 })
        .expect(404)

      expect(response.body.error).toBe("presentation not found")
    })

    test("Should not allow access regardless of user", async () => {
      // Create another user
      const otherUser = new User({
        email: "other@example.com",
        hashedPassword: await generateHash("password123"),
        username: "otheruser",
      })
      await otherUser.save()

      const otherToken = jwt.sign({ id: otherUser._id }, config.SECRET)

      const response = await api
        .put(`/api/presentation/${testPresentationId}/screenCount`)
        .set("Authorization", `Bearer ${otherToken}`)
        .send({ screenCount: 2 })
        .expect(403)

      expect(response.body.error).toBe("access denied")
    })
  })

  describe("PUT /api/presentation/:id/name", () => {
    test("Should update presentation name successfully", async () => {
      const newName = "Updated Presentation Name"
      const response = await api
        .put(`/api/presentation/${testPresentationId}/name`)
        .set("Authorization", authHeader)
        .send({ name: newName })
        .expect(200)

      expect(response.body.name).toBe(newName)

      const presentation = await Presentation.findById(testPresentationId)
      expect(presentation.name).toBe(newName)
    })

    test("Should trim whitespace from presentation name", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/name`)
        .set("Authorization", authHeader)
        .send({ name: "  Trimmed Name  " })
        .expect(200)

      expect(response.body.name).toBe("Trimmed Name")
    })

    test("Should fail with missing name", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/name`)
        .set("Authorization", authHeader)
        .send({})
        .expect(400)

      expect(response.body.error).toBe("Presentation name must be a string")
    })

    test("Should respond with 404 when presentation not found", async () => {
      const fakeId = new mongoose.Types.ObjectId()
      const response = await api
        .put(`/api/presentation/${fakeId}/name`)
        .set("Authorization", authHeader)
        .send({ name: "New Name" })
        .expect(404)

      expect(response.body.error).toBe("presentation not found")
    })
  })

  describe("Authorization checks", () => {
    let otherAuthHeader: any

    beforeEach(async () => {
      // Create another user
      await api
        .post("/api/signup")
        .send({ username: "otheruser", password: "otherpassword" })

      const response = await api
        .post("/api/login")
        .send({ username: "otheruser", password: "otherpassword" })

      otherAuthHeader = `Bearer ${response.body.token}`
    })

    test("Another user cannot edit presentation name", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/name`)
        .set("Authorization", otherAuthHeader)
        .send({ name: "I should not be able to change this" })
        .expect(403)

      expect(response.body.error).toBe("access denied")
    })

    test("Another user cannot delete presentation", async () => {
      const response = await api
        .delete(`/api/presentation/${testPresentationId}`)
        .set("Authorization", otherAuthHeader)
        .expect(403)

      expect(response.body.error).toBe("access denied")
    })

    test("Another user cannot update screen count", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/screenCount`)
        .set("Authorization", otherAuthHeader)
        .send({ screenCount: 2 })
        .expect(403)

      expect(response.body.error).toBe("access denied")
    })

    test("Another user cannot update index count", async () => {
      const response = await api
        .put(`/api/presentation/${testPresentationId}/indexCount`)
        .set("Authorization", otherAuthHeader)
        .send({ indexCount: 10 })
        .expect(403)

      expect(response.body.error).toBe("access denied")
    })
  })

  describe("Text elements", () => {
    const textUrl = () => `/api/presentation/${testPresentationId}`

    const createTextCue = (fields: Record<string, string | number> = {}) => {
      let request = api.put(textUrl()).set("Authorization", authHeader)
      for (const [key, value] of Object.entries({
        index: 0,
        cueName: "",
        screen: 1,
        text: "La nuit est tombée",
        textColor: "#ffcc00",
        textSize: 12,
        ...fields,
      })) {
        request = request.field(key, value)
      }
      return request
    }

    const cueAt = (body: any, index: number, screen: number) =>
      body.cues.find((cue: any) => cue.index === index && cue.screen === screen)

    test("creates a text element with its color and size", async () => {
      const response = await createTextCue().expect(200)

      const cue = cueAt(response.body, 0, 1)
      expect(cue.text).toBe("La nuit est tombée")
      expect(cue.textColor).toBe("#ffcc00")
      expect(cue.textSize).toBe(12)
      expect(cue.cueType).toBe("visual")
    })

    test.each(["crawl", "scroll-up", "scroll-down"])(
      "stores the %s animation",
      async (textEffect) => {
        const response = await createTextCue({ textEffect }).expect(200)

        expect(cueAt(response.body, 0, 1).textEffect).toBe(textEffect)
      }
    )

    test("stores the looping flag and leaves it unset by default", async () => {
      const looping = await createTextCue({
        textEffect: "crawl",
        textEffectLoop: "true",
      }).expect(200)
      expect(cueAt(looping.body, 0, 1).textEffectLoop).toBe(true)

      const plain = await createTextCue({
        index: 1,
        textEffect: "crawl",
      }).expect(200)
      expect(cueAt(plain.body, 1, 1).textEffectLoop).toBeUndefined()
    })

    test("stores an animation speed", async () => {
      const response = await createTextCue({
        textEffect: "scroll-up",
        textEffectSpeed: 2,
      }).expect(200)

      expect(cueAt(response.body, 0, 1).textEffectSpeed).toBe(2)
    })

    test("leaves the animation unset when none is given", async () => {
      const response = await createTextCue().expect(200)

      expect(cueAt(response.body, 0, 1).textEffect).toBeUndefined()
    })

    test("keeps line breaks and trims the ends of the text", async () => {
      const response = await createTextCue({ text: "  line 1\nline 2  " })

      expect(cueAt(response.body, 0, 1).text).toBe("line 1\nline 2")
    })

    test("a blank text creates a plain color element", async () => {
      const response = await createTextCue({ text: "   " }).expect(200)

      const cue = cueAt(response.body, 0, 1)
      expect(cue.text).toBeUndefined()
      expect(cue.textColor).toBeUndefined()
    })

    test("the text is still there when the presentation is read again", async () => {
      await createTextCue().expect(200)

      const response = await api
        .get(textUrl())
        .set("Authorization", authHeader)
        .expect(200)

      expect(cueAt(response.body, 0, 1).text).toBe("La nuit est tombée")
    })

    test("refuses text together with a media file", async () => {
      const response = await api
        .put(textUrl())
        .set("Authorization", authHeader)
        .attach("image", mockImageBuffer, "mock_image.png")
        .field("index", 0)
        .field("cueName", "image")
        .field("screen", 1)
        .field("text", "hello")
        .expect(400)

      expect(response.body.error).toMatch(/Text is only allowed/)
    })

    test("refuses text on the audio row", async () => {
      const audioRow = 5
      const response = await createTextCue({ screen: audioRow }).expect(400)

      expect(response.body.error).toMatch(/Text is only allowed/)
    })

    test("refuses a text sent more than once", async () => {
      const response = await api
        .put(textUrl())
        .set("Authorization", authHeader)
        .field("index", 0)
        .field("cueName", "")
        .field("screen", 1)
        .field("text", "one")
        .field("text", "two")
        .expect(400)

      expect(response.body.error).toMatch(/text must be a string/)
    })

    test("the model refuses text on an audio element", async () => {
      const presentation = await Presentation.findById(testPresentationId)
      presentation.cues.push({
        cueType: "audio",
        index: 0,
        name: "sound",
        screen: presentation.screenCount + 1,
        text: "not allowed here",
      })

      await expect(presentation.save()).rejects.toThrow(/Text is only allowed/)
    })

    test.each([
      ["a text that is too long", { text: "a".repeat(501) }, /at most 500/],
      ["a color that is not hex", { textColor: "yellow" }, /textColor/],
      ["a size of zero", { textSize: 0 }, /textSize/],
      ["a size above the maximum", { textSize: 101 }, /textSize/],
      ["a size that is not a number", { textSize: "big" }, /textSize/],
      ["an unknown animation", { textEffect: "spin" }, /textEffect/],
      [
        "a speed below the minimum",
        { textEffectSpeed: 0.1 },
        /textEffectSpeed/,
      ],
      ["a speed above the maximum", { textEffectSpeed: 5 }, /textEffectSpeed/],
      [
        "a speed that is not a number",
        { textEffectSpeed: "fast" },
        /textEffectSpeed/,
      ],
      [
        "a loop flag that is not a boolean",
        { textEffectLoop: "yes" },
        /textEffectLoop/,
      ],
    ])("refuses %s", async (_label, fields, message) => {
      const response = await createTextCue(fields).expect(400)

      expect(response.body.error).toMatch(message)
    })

    describe("editing an existing text element", () => {
      let textCueId: any

      beforeEach(async () => {
        const created = await createTextCue().expect(200)
        textCueId = cueAt(created.body, 0, 1)._id
      })

      const updateTextCue = (fields: Record<string, string | number> = {}) => {
        let request = api
          .put(`${textUrl()}/${textCueId}`)
          .set("Authorization", authHeader)
          .field("index", 0)
          .field("cueName", "")
          .field("screen", 1)
          .field("image", "null")
        for (const [key, value] of Object.entries(fields)) {
          request = request.field(key, value)
        }
        return request
      }

      test("changes the text and keeps the color and size it had", async () => {
        const response = await updateTextCue({ text: "Peter Grimes" }).expect(
          200
        )

        expect(response.body.text).toBe("Peter Grimes")
        expect(response.body.textColor).toBe("#ffcc00")
        expect(response.body.textSize).toBe(12)
      })

      test("changes the color and the size", async () => {
        const response = await updateTextCue({
          text: "La nuit est tombée",
          textColor: "#112233",
          textSize: 30,
        }).expect(200)

        expect(response.body.textColor).toBe("#112233")
        expect(response.body.textSize).toBe(30)
      })

      test("moving the element leaves its text alone", async () => {
        const response = await api
          .put(`${textUrl()}/${textCueId}`)
          .set("Authorization", authHeader)
          .field("index", 2)
          .field("cueName", "")
          .field("screen", 1)
          .field("image", "null")
          .expect(200)

        expect(response.body.index).toBe(2)
        expect(response.body.text).toBe("La nuit est tombée")
        expect(response.body.textSize).toBe(12)
      })

      test("an explicit empty text turns it back into a plain element", async () => {
        const response = await updateTextCue({ text: "" }).expect(200)

        expect(response.body.text).toBeUndefined()
        expect(response.body.textColor).toBeUndefined()
        expect(response.body.textSize).toBeUndefined()
      })

      test("uploading a file onto it replaces the text", async () => {
        const response = await api
          .put(`${textUrl()}/${textCueId}`)
          .set("Authorization", authHeader)
          .attach("image", mockImageBuffer, "mock_image.png")
          .field("index", 0)
          .field("cueName", "now an image")
          .field("screen", 1)
          .expect(200)

        expect(response.body.text).toBeUndefined()
        expect(response.body.file).toBeTruthy()
      })

      test("refuses moving it onto the audio row", async () => {
        const response = await api
          .put(`${textUrl()}/${textCueId}`)
          .set("Authorization", authHeader)
          .field("index", 0)
          .field("cueName", "a name, so only the text is at fault")
          .field("screen", 5)
          .field("image", "null")
          .expect(400)

        expect(response.body.error).toMatch(/Text is only allowed/)
      })

      test("refuses invalid text fields on update", async () => {
        await updateTextCue({ textSize: 500 }).expect(400)
        await updateTextCue({ textColor: "nope" }).expect(400)
      })
    })

    test("refuses adding text to an element that keeps its image", async () => {
      const created = await createCue(0, "photo", 1)
      const imageCueId = cueAt(created.body, 0, 1)._id

      const response = await api
        .put(`${textUrl()}/${imageCueId}`)
        .set("Authorization", authHeader)
        .field("index", 0)
        .field("cueName", "photo")
        .field("screen", 1)
        .field("text", "caption")
        .expect(400)

      expect(response.body.error).toMatch(/Text is only allowed/)
    })
  })

  describe("Image elements", () => {
    const imageUrl = () => `/api/presentation/${testPresentationId}`

    const createImageCue = (fields: Record<string, string | number> = {}) => {
      let request = api
        .put(imageUrl())
        .set("Authorization", authHeader)
        .attach("image", mockImageBuffer, "mock_image.png")
      for (const [key, value] of Object.entries({
        index: 0,
        cueName: "overlay",
        screen: 1,
        ...fields,
      })) {
        request = request.field(key, value)
      }
      return request
    }

    const cueAt = (body: any, index: number, screen: number) =>
      body.cues.find((cue: any) => cue.index === index && cue.screen === screen)

    test("stores the fade animation", async () => {
      const response = await createImageCue({ imageEffect: "fade" }).expect(200)

      expect(cueAt(response.body, 0, 1).imageEffect).toBe("fade")
    })

    test("leaves the animation unset when none is given", async () => {
      const response = await createImageCue().expect(200)

      expect(cueAt(response.body, 0, 1).imageEffect).toBeUndefined()
    })

    test("stores the looping flag and leaves it unset by default", async () => {
      const looping = await createImageCue({
        imageEffect: "fade",
        imageEffectLoop: "true",
      }).expect(200)
      expect(cueAt(looping.body, 0, 1).imageEffectLoop).toBe(true)

      const plain = await createImageCue({
        index: 1,
        imageEffect: "fade",
      }).expect(200)
      expect(cueAt(plain.body, 1, 1).imageEffectLoop).toBeUndefined()
    })

    test("stores an animation speed", async () => {
      const response = await createImageCue({
        imageEffect: "fade",
        imageEffectSpeed: 2,
      }).expect(200)

      expect(cueAt(response.body, 0, 1).imageEffectSpeed).toBe(2)
    })

    test.each([
      ["an unknown animation", { imageEffect: "spin" }, /imageEffect/],
      [
        "a speed below the minimum",
        { imageEffectSpeed: 0.1 },
        /imageEffectSpeed/,
      ],
      [
        "a speed above the maximum",
        { imageEffectSpeed: 5 },
        /imageEffectSpeed/,
      ],
      [
        "a speed that is not a number",
        { imageEffectSpeed: "fast" },
        /imageEffectSpeed/,
      ],
    ])("refuses %s", async (_label, fields, message) => {
      const response = await createImageCue(fields).expect(400)

      expect(response.body.error).toMatch(message)
    })

    test("does not store the animation on a color-only element", async () => {
      const response = await api
        .put(imageUrl())
        .set("Authorization", authHeader)
        .field("index", 0)
        .field("cueName", "color")
        .field("screen", 1)
        .field("imageEffect", "fade")
        .expect(200)

      expect(cueAt(response.body, 0, 1).imageEffect).toBeUndefined()
    })

    describe("editing an existing image element", () => {
      let imageCueId: any

      beforeEach(async () => {
        const created = await createImageCue().expect(200)
        imageCueId = cueAt(created.body, 0, 1)._id
      })

      const updateImageCue = (fields: Record<string, string | number> = {}) => {
        let request = api
          .put(`${imageUrl()}/${imageCueId}`)
          .set("Authorization", authHeader)
        for (const [key, value] of Object.entries({
          index: 0,
          cueName: "overlay",
          screen: 1,
          ...fields,
        })) {
          request = request.field(key, value)
        }
        return request
      }

      test("adds an animation to an element that had none", async () => {
        const response = await updateImageCue({ imageEffect: "fade" }).expect(
          200
        )

        expect(response.body.imageEffect).toBe("fade")
      })

      test("changes the animation speed", async () => {
        const response = await updateImageCue({
          imageEffect: "fade",
          imageEffectSpeed: 2,
        }).expect(200)

        expect(response.body.imageEffectSpeed).toBe(2)
      })

      test("clears the animation when the file is removed", async () => {
        await updateImageCue({ imageEffect: "fade" }).expect(200)

        const response = await api
          .put(`${imageUrl()}/${imageCueId}`)
          .set("Authorization", authHeader)
          .field("index", 0)
          .field("cueName", "now a color")
          .field("screen", 1)
          .field("image", "null")
          .expect(200)

        expect(response.body.imageEffect).toBeUndefined()
      })

      test("refuses invalid animation fields on update", async () => {
        await updateImageCue({ imageEffect: "spin" }).expect(400)
        await updateImageCue({ imageEffectSpeed: 10 }).expect(400)
      })
    })
  })

  describe("Storage routing", () => {
    test("an aws presentation keeps uploading to S3 even when Drive is linked", async () => {
      const owner = await User.findOne({ username: "testuser" })
      owner.driveToken = "owner-drive-token"
      await owner.save()

      await api
        .put(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .field("index", 0)
        .field("cueName", "Photo")
        .field("screen", 1)
        .attach("image", Buffer.from("bytes"), "photo.png")
        .expect(200)

      const stored = await Presentation.findById(testPresentationId)
      const cue = stored.cues.find((item: any) => item.name === "Photo")
      expect(cue.file.driveId).toBeUndefined()

      owner.driveToken = undefined
      await owner.save()
    })

    test("reading a presentation signs its S3 media even when Drive is linked", async () => {
      const owner = await User.findOne({ username: "testuser" })
      owner.driveToken = "owner-drive-token"
      await owner.save()

      await api
        .put(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .field("index", 1)
        .field("cueName", "Photo2")
        .field("screen", 1)
        .attach("image", Buffer.from("bytes"), "photo2.png")
        .expect(200)

      const response = await api
        .get(`/api/presentation/${testPresentationId}`)
        .set("Authorization", authHeader)
        .expect(200)

      const cue = response.body.cues.find((item: any) => item.name === "Photo2")
      expect(cue.file.url).toContain("X-Amz-Signature")

      owner.driveToken = undefined
      await owner.save()
    })
  })

  describe("Read-only sharing", () => {
    let viewerAuthHeader: any

    beforeEach(async () => {
      await api
        .post("/api/signup")
        .send({ username: "vieweruser", password: "viewerpassword" })

      const response = await api
        .post("/api/login")
        .send({ username: "vieweruser", password: "viewerpassword" })

      viewerAuthHeader = `Bearer ${response.body.token}`
    })

    const enableSharing = async () => {
      const response = await api
        .post(`/api/presentation/${testPresentationId}/share`)
        .set("Authorization", authHeader)
        .expect(200)
      return response.body.shareToken as string
    }

    const addDriveCue = async () => {
      const owner = await User.findOne({ username: "testuser" })
      owner.driveToken = "owner-drive-token"
      await owner.save()

      const presentation = await Presentation.findById(testPresentationId)
      presentation.cues.push({
        cueType: "visual",
        index: 0,
        screen: 1,
        name: "Drive photo",
        file: { id: "local-id", name: "photo.png", driveId: "drive-abc" },
      })
      await presentation.save()
    }

    test("a Drive-backed media keeps a usable url instead of a dead S3 one", async () => {
      await addDriveCue()
      const token = await enableSharing()

      const response = await api
        .get(`/api/presentation/shared/${token}`)
        .set("Authorization", viewerAuthHeader)
        .expect(200)

      const cue = response.body.cues.find(
        (item: any) => item.file?.driveId === "drive-abc"
      )
      expect(cue.file.url).toContain("X-Amz-Signature")
    })

    test("sharing refuses to copy Drive media without a linked account", async () => {
      await addDriveCue()
      const owner = await User.findOne({ username: "testuser" })
      owner.driveToken = undefined
      await owner.save()

      const response = await api
        .post(`/api/presentation/${testPresentationId}/share`)
        .set("Authorization", authHeader)
        .expect(400)

      expect(response.body.error).toMatch(/Reconnect Google Drive/)
      const stored = await Presentation.findById(testPresentationId)
      expect(stored.shareToken).toBeUndefined()
    })

    test("the owner can turn sharing on and gets a token", async () => {
      const token = await enableSharing()

      expect(typeof token).toBe("string")
      expect(token.length).toBeGreaterThanOrEqual(24)
      const stored = await Presentation.findById(testPresentationId)
      expect(stored.shareToken).toBe(token)
    })

    test("turning sharing on twice keeps the same link", async () => {
      const first = await enableSharing()
      const second = await enableSharing()

      expect(second).toBe(first)
    })

    test("another user cannot turn sharing on or off", async () => {
      await api
        .post(`/api/presentation/${testPresentationId}/share`)
        .set("Authorization", viewerAuthHeader)
        .expect(403)

      await enableSharing()

      await api
        .delete(`/api/presentation/${testPresentationId}/share`)
        .set("Authorization", viewerAuthHeader)
        .expect(403)
    })

    test("sharing requires authentication", async () => {
      await api
        .post(`/api/presentation/${testPresentationId}/share`)
        .expect(401)
    })

    test("a Google Drive presentation can be shared too", async () => {
      await Presentation.findByIdAndUpdate(testPresentationId, {
        storage: "googleDrive",
      })

      const response = await api
        .post(`/api/presentation/${testPresentationId}/share`)
        .set("Authorization", authHeader)
        .expect(200)

      expect(typeof response.body.shareToken).toBe("string")
      const stored = await Presentation.findById(testPresentationId)
      expect(stored.shareToken).toBe(response.body.shareToken)
    })

    test("a viewer can open a Google Drive presentation through the link", async () => {
      await addDriveCue()
      await Presentation.findByIdAndUpdate(testPresentationId, {
        storage: "googleDrive",
      })
      const token = await enableSharing()

      const response = await api
        .get(`/api/presentation/shared/${token}`)
        .set("Authorization", viewerAuthHeader)
        .expect(200)

      const cue = response.body.cues.find(
        (item: any) => item.file?.driveId === "drive-abc"
      )
      expect(cue.file.url).toContain("X-Amz-Signature")
    })

    test("a logged-in user can read the presentation through the link", async () => {
      await createCue(0, "shared cue", 1)
      const token = await enableSharing()

      const response = await api
        .get(`/api/presentation/shared/${token}`)
        .set("Authorization", viewerAuthHeader)
        .expect(200)

      expect(response.body.name).toBe("Test presentation")
      expect(response.body.cues).toHaveLength(1)
      expect(response.body.cues[0].file.url).toBeTruthy()
    })

    test("reading through the link does not touch the owner's lastUsed", async () => {
      const token = await enableSharing()
      const before = (await Presentation.findById(testPresentationId)).lastUsed

      await api
        .get(`/api/presentation/shared/${token}`)
        .set("Authorization", viewerAuthHeader)
        .expect(200)

      const after = (await Presentation.findById(testPresentationId)).lastUsed
      expect(after.getTime()).toBe(before.getTime())
    })

    test("the link is refused without a login", async () => {
      const token = await enableSharing()

      const response = await api
        .get(`/api/presentation/shared/${token}`)
        .expect(401)

      expect(response.body.error).toBe("authentication required")
    })

    describe("demo presentation", () => {
      afterEach(() => {
        jest.restoreAllMocks()
      })

      test("opens without a login", async () => {
        const token = await enableSharing()
        jest.replaceProperty(config, "DEMO_SHARE_TOKEN", token)

        const response = await api
          .get(`/api/presentation/shared/${token}`)
          .expect(200)

        expect(response.body.id).toBe(String(testPresentationId))
      })

      test("serves its scores without a login", async () => {
        const presentation = await Presentation.findById(testPresentationId)
        presentation.scores.push({
          title: "Demo Score",
          source: "upload",
          file: {
            id: "score-file-demo",
            name: "demo.pdf",
            type: "application/pdf",
          },
        })
        await presentation.save()
        const scoreId = presentation.scores[0]._id
        const token = await enableSharing()
        jest.replaceProperty(config, "DEMO_SHARE_TOKEN", token)
        S3Mock.on(GetObjectCommand).resolves({
          Body: Readable.from([Buffer.from("%PDF")]),
          ContentType: "application/pdf",
          ContentLength: 4,
        })

        await api
          .get(`/api/presentation/shared/${token}/scores/${scoreId}/file`)
          .expect(200)
      })

      test("other share links still need a login", async () => {
        const token = await enableSharing()
        jest.replaceProperty(config, "DEMO_SHARE_TOKEN", "another-token")

        const response = await api
          .get(`/api/presentation/shared/${token}`)
          .expect(401)

        expect(response.body.error).toBe("authentication required")
      })
    })

    test("an unknown token is a 404", async () => {
      const response = await api
        .get("/api/presentation/shared/not-a-real-token")
        .set("Authorization", viewerAuthHeader)
        .expect(404)

      expect(response.body.error).toBe("shared presentation not found")
    })

    test("the link gives read access only", async () => {
      const token = await enableSharing()

      await api
        .get(`/api/presentation/shared/${token}`)
        .set("Authorization", viewerAuthHeader)
        .expect(200)

      await api
        .put(`/api/presentation/${testPresentationId}/name`)
        .set("Authorization", viewerAuthHeader)
        .send({ name: "hijacked" })
        .expect(403)
      await api
        .get(`/api/presentation/${testPresentationId}`)
        .set("Authorization", viewerAuthHeader)
        .expect(403)
      await api
        .delete(`/api/presentation/${testPresentationId}`)
        .set("Authorization", viewerAuthHeader)
        .expect(403)
    })

    test("turning sharing off kills the link", async () => {
      const token = await enableSharing()

      await api
        .delete(`/api/presentation/${testPresentationId}/share`)
        .set("Authorization", authHeader)
        .expect(204)

      await api
        .get(`/api/presentation/shared/${token}`)
        .set("Authorization", viewerAuthHeader)
        .expect(404)

      const renewed = await enableSharing()
      expect(renewed).not.toBe(token)
    })

    test("viewers get scores pointed at the share-link file route", async () => {
      const presentation = await Presentation.findById(testPresentationId)
      presentation.scores.push({
        title: "Shared Score",
        source: "upload",
        file: {
          id: "score-file-shared",
          name: "shared.pdf",
          type: "application/pdf",
        },
      })
      await presentation.save()
      const scoreId = presentation.scores[0]._id
      const token = await enableSharing()

      const response = await api
        .get(`/api/presentation/shared/${token}`)
        .set("Authorization", viewerAuthHeader)
        .expect(200)

      expect(response.body.scores[0].file.proxyUrl).toBe(
        `/api/presentation/shared/${token}/scores/${scoreId}/file`
      )

      S3Mock.on(GetObjectCommand).resolves({
        Body: Readable.from([Buffer.from("%PDF")]),
        ContentType: "application/pdf",
        ContentLength: 4,
      })

      const file = await api
        .get(`/api/presentation/shared/${token}/scores/${scoreId}/file`)
        .set("Authorization", viewerAuthHeader)
        .expect(200)
      expect(file.headers["content-type"]).toMatch(/application\/pdf/)

      await api
        .get(`/api/presentation/${testPresentationId}/scores/${scoreId}/file`)
        .set("Authorization", viewerAuthHeader)
        .expect(403)
    })

    const addSharedScore = async () => {
      const presentation = await Presentation.findById(testPresentationId)
      presentation.scores.push({
        title: "Shared Score",
        source: "upload",
        file: {
          id: "score-file-shared",
          name: "shared.pdf",
          type: "application/pdf",
        },
      })
      await presentation.save()
      return presentation.scores[0]._id
    }

    test("a score with no stored file has no proxy URL in the shared view", async () => {
      const presentation = await Presentation.findById(testPresentationId)
      presentation.scores.push({
        title: "External Score",
        source: "imslp",
        sourceUrl: "https://imslp.org/score.pdf",
      })
      await presentation.save()
      const token = await enableSharing()

      const response = await api
        .get(`/api/presentation/shared/${token}`)
        .set("Authorization", viewerAuthHeader)
        .expect(200)

      expect(response.body.scores).toHaveLength(1)
      expect(response.body.scores[0].file?.proxyUrl).toBeUndefined()
    })

    test("an unknown score through the link is a 404", async () => {
      const token = await enableSharing()

      const response = await api
        .get(
          `/api/presentation/shared/${token}/scores/${new mongoose.Types.ObjectId()}/file`
        )
        .set("Authorization", viewerAuthHeader)
        .expect(404)

      expect(response.body.error).toBe("Score not found")
    })

    test("a score whose file has no readable body is a 404", async () => {
      const scoreId = await addSharedScore()
      const token = await enableSharing()
      S3Mock.on(GetObjectCommand).resolves({})

      const response = await api
        .get(`/api/presentation/shared/${token}/scores/${scoreId}/file`)
        .set("Authorization", viewerAuthHeader)
        .expect(404)

      expect(response.body.error).toBe("Score file not found")
    })

    test("a storage failure while streaming a shared score is a 500", async () => {
      const scoreId = await addSharedScore()
      const token = await enableSharing()
      S3Mock.on(GetObjectCommand).rejects(new Error("storage down"))

      await api
        .get(`/api/presentation/shared/${token}/scores/${scoreId}/file`)
        .set("Authorization", viewerAuthHeader)
        .expect(500)
    })

    test("a failure while preparing the shared view is a 500", async () => {
      const token = await enableSharing()
      const helper = require("../utils/helper")
      const spy = jest
        .spyOn(helper, "processS3MediaFiles")
        .mockRejectedValueOnce(new Error("storage down"))

      await api
        .get(`/api/presentation/shared/${token}`)
        .set("Authorization", viewerAuthHeader)
        .expect(500)

      spy.mockRestore()
    })

    test("a database failure while turning sharing on is a 500", async () => {
      const spy = jest
        .spyOn(Presentation.prototype, "save")
        .mockRejectedValueOnce(new Error("db down"))

      await api
        .post(`/api/presentation/${testPresentationId}/share`)
        .set("Authorization", authHeader)
        .expect(500)

      spy.mockRestore()
    })

    test("a database failure while turning sharing off is a 500", async () => {
      await enableSharing()
      const spy = jest
        .spyOn(Presentation.prototype, "save")
        .mockRejectedValueOnce(new Error("db down"))

      await api
        .delete(`/api/presentation/${testPresentationId}/share`)
        .set("Authorization", authHeader)
        .expect(500)

      spy.mockRestore()
    })
  })

  describe("Admin Access", () => {
    let adminToken: any

    beforeEach(async () => {
      // Create the admin user before each test in this block
      const adminUser = new User({
        username: "adminuser",
        passwordHash: await generateHash("password"),
        isAdmin: true,
      })
      await adminUser.save()

      adminToken = jwt.sign({ id: adminUser._id }, config.SECRET)
    })

    test("Admin can access another user's presentation", async () => {
      await api
        .get(`/api/presentation/${testPresentationId}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200)
    })

    test("Admin can modify another user's presentation", async () => {
      await api
        .put(`/api/presentation/${testPresentationId}/name`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Admin Edited Name" })
        .expect(200)

      const updatedPresentation =
        await Presentation.findById(testPresentationId)
      expect(updatedPresentation.name).toBe("Admin Edited Name")
    })
  })
})

describe("PUT /api/presentation/:id/frameLabel", () => {
  let authHeader: any
  let testPresentationId: any

  beforeEach(async () => {
    await User.deleteMany({})
    await Presentation.deleteMany({})

    const user = new User({
      username: "framelabel-user",
      passwordHash: "test-password-hash",
    })
    await user.save()
    authHeader = `Bearer ${jwt.sign({ id: user._id }, config.SECRET)}`

    const presentation = new Presentation({
      name: "Frame Label Test Presentation",
      user: user._id,
      screenCount: 1,
      indexCount: 5,
    })
    await presentation.save()
    testPresentationId = presentation._id
  })

  test("Should store a trimmed label", async () => {
    const response = await api
      .put(`/api/presentation/${testPresentationId}/frameLabel`)
      .set("Authorization", authHeader)
      .send({ index: 1, label: "  Intro  " })
      .expect(200)

    expect(response.body.frameLabels).toEqual({ "1": "Intro" })
  })

  test("Should clear a label when given an empty one", async () => {
    await api
      .put(`/api/presentation/${testPresentationId}/frameLabel`)
      .set("Authorization", authHeader)
      .send({ index: 1, label: "Intro" })
      .expect(200)

    const response = await api
      .put(`/api/presentation/${testPresentationId}/frameLabel`)
      .set("Authorization", authHeader)
      .send({ index: 1, label: "   " })
      .expect(200)

    expect(response.body.frameLabels).toEqual({})
    const updated = await Presentation.findById(testPresentationId)
    expect(updated.frameLabels).toBeUndefined()
  })

  test("Should reject an out-of-range index or an oversized label", async () => {
    for (const body of [
      { index: -1, label: "x" },
      { index: 5, label: "x" },
      { index: 1.5, label: "x" },
      { index: 1, label: "x".repeat(61) },
      { index: 1, label: 42 },
    ]) {
      await api
        .put(`/api/presentation/${testPresentationId}/frameLabel`)
        .set("Authorization", authHeader)
        .send(body)
        .expect(400)
    }

    const updated = await Presentation.findById(testPresentationId)
    expect(updated.frameLabels).toBeUndefined()
  })

  test("Should refuse to save a label outside the timeline", async () => {
    const presentation = await Presentation.findById(testPresentationId)
    presentation.frameLabels = new Map([["99", "Ghost"]])

    await expect(presentation.save()).rejects.toThrow()
  })

  test("Should refuse to save an empty label", async () => {
    const presentation = await Presentation.findById(testPresentationId)
    presentation.frameLabels = new Map([["1", "   "]])

    await expect(presentation.save()).rejects.toThrow()
  })

  test("Should drop labels past the end when the timeline shrinks", async () => {
    await api
      .put(`/api/presentation/${testPresentationId}/frameLabel`)
      .set("Authorization", authHeader)
      .send({ index: 4, label: "Outro" })
      .expect(200)
    await api
      .put(`/api/presentation/${testPresentationId}/frameLabel`)
      .set("Authorization", authHeader)
      .send({ index: 1, label: "Intro" })
      .expect(200)

    await api
      .put(`/api/presentation/${testPresentationId}/indexCount`)
      .set("Authorization", authHeader)
      .send({ indexCount: 3 })
      .expect(200)

    const updated = await Presentation.findById(testPresentationId)
    expect(updated.frameLabels.get("1")).toBe("Intro")
    expect(updated.frameLabels.get("4")).toBeUndefined()
  })
})

describe("PUT /api/presentation/:id/shiftIndexes", () => {
  let authHeader: any
  let testPresentationId: any

  beforeEach(async () => {
    await User.deleteMany({})
    await Presentation.deleteMany({})

    const user = new User({
      username: "shiftindexes-user",
      passwordHash: "test-password-hash",
    })
    await user.save()

    authHeader = `Bearer ${jwt.sign({ id: user._id }, config.SECRET)}`

    const presentation = new Presentation({
      name: "Shift Indexes Test Presentation",
      user: user._id,
      screenCount: 3,
      indexCount: 6,
      cues: [
        { cueType: "visual", index: 0, name: "First Cue", screen: 1 },
        { cueType: "visual", index: 2, name: "Second Cue", screen: 1 },
        { cueType: "visual", index: 4, name: "Third Cue", screen: 1 },
      ],
    })
    await presentation.save()

    testPresentationId = presentation._id
  })

  test("Should leave score markers alone on a lane-scoped shift", async () => {
    const presentation = await Presentation.findById(testPresentationId)
    presentation.scores.push({
      title: "Score",
      markers: [{ page: 1, frameIndex: 4, rect: { x: 0, y: 0 } }],
    })
    await presentation.save()

    await api
      .put(`/api/presentation/${testPresentationId}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 0, direction: "right", screen: 1, layer: 0 })
      .expect(200)

    const updated = await Presentation.findById(testPresentationId)
    expect(updated.scores[0].markers[0].frameIndex).toBe(4)
  })

  test("Should move frame labels with the frames on a structural shift", async () => {
    await api
      .put(`/api/presentation/${testPresentationId}/frameLabel`)
      .set("Authorization", authHeader)
      .send({ index: 2, label: "Chorus" })
      .expect(200)

    await api
      .put(`/api/presentation/${testPresentationId}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 0, direction: "right" })
      .expect(200)

    const updated = await Presentation.findById(testPresentationId)
    expect(updated.frameLabels.get("3")).toBe("Chorus")
    expect(updated.frameLabels.get("2")).toBeUndefined()
  })

  test("Should leave a label at or before the insertion point where it is", async () => {
    await api
      .put(`/api/presentation/${testPresentationId}/frameLabel`)
      .set("Authorization", authHeader)
      .send({ index: 0, label: "Intro" })
      .expect(200)
    await api
      .put(`/api/presentation/${testPresentationId}/frameLabel`)
      .set("Authorization", authHeader)
      .send({ index: 4, label: "Outro" })
      .expect(200)

    await api
      .put(`/api/presentation/${testPresentationId}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 1, direction: "right" })
      .expect(200)

    const updated = await Presentation.findById(testPresentationId)
    expect(updated.frameLabels.get("0")).toBe("Intro")
    expect(updated.frameLabels.get("5")).toBe("Outro")
  })

  test("Should leave frame labels alone on a lane-scoped shift", async () => {
    await api
      .put(`/api/presentation/${testPresentationId}/frameLabel`)
      .set("Authorization", authHeader)
      .send({ index: 2, label: "Chorus" })
      .expect(200)

    await api
      .put(`/api/presentation/${testPresentationId}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 0, direction: "right", screen: 1, layer: 0 })
      .expect(200)

    const updated = await Presentation.findById(testPresentationId)
    expect(updated.frameLabels.get("2")).toBe("Chorus")
  })

  test("Should shift only the named lane when a scope is given", async () => {
    const presentation = await Presentation.findById(testPresentationId)
    presentation.cues.push({
      cueType: "visual",
      index: 2,
      name: "Other screen",
      screen: 2,
    })
    await presentation.save()

    await api
      .put(`/api/presentation/${testPresentationId}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 0, direction: "right", screen: 1, layer: 0 })
      .expect(200)

    const updated = await Presentation.findById(testPresentationId)
    const onOtherScreen = updated.cues.find((cue: any) => cue.screen === 2)
    expect(onOtherScreen.index).toBe(2)
    expect(
      updated.cues
        .filter((cue: any) => cue.screen === 1)
        .map((cue: any) => cue.index)
    ).toEqual([0, 3, 5])
  })

  test("Should stop shifting at endIndex", async () => {
    await api
      .put(`/api/presentation/${testPresentationId}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 0, direction: "right", endIndex: 2 })
      .expect(200)

    const updated = await Presentation.findById(testPresentationId)
    expect(
      updated.cues
        .map((cue: any) => cue.index)
        .sort((a: number, b: number) => a - b)
    ).toEqual([0, 3, 4])
  })

  test("Should reject a scope that is not numeric", async () => {
    for (const body of [
      { startIndex: 0, direction: "right", endIndex: "2" },
      { startIndex: 0, direction: "right", screen: "1" },
      { startIndex: 0, direction: "right", layer: "0" },
    ]) {
      await api
        .put(`/api/presentation/${testPresentationId}/shiftIndexes`)
        .set("Authorization", authHeader)
        .send(body)
        .expect(400)
    }

    const updated = await Presentation.findById(testPresentationId)
    expect(
      updated.cues
        .map((cue: any) => cue.index)
        .sort((a: number, b: number) => a - b)
    ).toEqual([0, 2, 4])
  })

  test("Should shift indices right successfully", async () => {
    const response = await api
      .put(`/api/presentation/${testPresentationId}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 0, direction: "right" })
      .expect(200)

    expect(response.body.shifted).toBe(true)

    const presentation = await Presentation.findById(testPresentationId)
    const cues = presentation.cues
    const first = cues.find((c: any) => c.name === "First Cue")
    const second = cues.find((c: any) => c.name === "Second Cue")
    const third = cues.find((c: any) => c.name === "Third Cue")
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    expect(third).toBeDefined()
    expect(first.index).toBe(0)
    expect(second.index).toBe(3)
    expect(third.index).toBe(5)
  })

  test("Should shift indices left successfully", async () => {
    const response = await api
      .put(`/api/presentation/${testPresentationId}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 2, direction: "left" })
      .expect(200)

    expect(response.body.shifted).toBe(true)

    const presentation = await Presentation.findById(testPresentationId)
    const cues = presentation.cues
    const first = cues.find((c: any) => c.name === "First Cue")
    const second = cues.find((c: any) => c.name === "Second Cue")
    const third = cues.find((c: any) => c.name === "Third Cue")
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    expect(third).toBeDefined()
    expect(first.index).toBe(0)
    expect(second.index).toBe(2)
    expect(third.index).toBe(3)
  })

  test("Should shift score marker frameIndex right along with cues", async () => {
    const presentation = new Presentation({
      name: "Shift Indexes With Markers",
      user: (await Presentation.findById(testPresentationId)).user,
      screenCount: 3,
      indexCount: 6,
      cues: [],
      scores: [
        {
          title: "Test Score",
          markers: [
            { page: 1, frameIndex: 1 },
            { page: 1, frameIndex: 2 },
          ],
        },
      ],
    })
    await presentation.save()

    await api
      .put(`/api/presentation/${presentation._id}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 1, direction: "right" })
      .expect(200)

    const updated = await Presentation.findById(presentation._id)
    const frameIndexes = updated.scores[0].markers
      .map((marker: any) => marker.frameIndex)
      .sort((a: number, b: number) => a - b)
    expect(frameIndexes).toEqual([1, 3])
  })

  test("Should shift score marker frameIndex left along with cues", async () => {
    const presentation = new Presentation({
      name: "Shift Indexes With Markers",
      user: (await Presentation.findById(testPresentationId)).user,
      screenCount: 3,
      indexCount: 6,
      cues: [],
      scores: [
        {
          title: "Test Score",
          markers: [
            { page: 1, frameIndex: 1 },
            { page: 1, frameIndex: 2 },
          ],
        },
      ],
    })
    await presentation.save()

    await api
      .put(`/api/presentation/${presentation._id}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 1, direction: "left" })
      .expect(200)

    const updated = await Presentation.findById(presentation._id)
    const frameIndexes = updated.scores[0].markers
      .map((marker: any) => marker.frameIndex)
      .sort((a: number, b: number) => a - b)
    expect(frameIndexes).toEqual([1, 1])
  })

  test("Should not shift a marker at or before startIndex", async () => {
    const presentation = new Presentation({
      name: "Shift Indexes With Markers",
      user: (await Presentation.findById(testPresentationId)).user,
      screenCount: 3,
      indexCount: 6,
      cues: [],
      scores: [
        {
          title: "Test Score",
          markers: [{ page: 1, frameIndex: 1 }],
        },
      ],
    })
    await presentation.save()

    await api
      .put(`/api/presentation/${presentation._id}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 1, direction: "right" })
      .expect(200)

    const updated = await Presentation.findById(presentation._id)
    expect(updated.scores[0].markers[0].frameIndex).toBe(1)
  })

  test("Should fail with invalid direction", async () => {
    const response = await api
      .put(`/api/presentation/${testPresentationId}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 1, direction: "invalid" })
      .expect(400)

    expect(response.body.error).toBe("Invalid parameters")
  })

  test("Should fail with missing startIndex", async () => {
    const response = await api
      .put(`/api/presentation/${testPresentationId}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ direction: "right" })
      .expect(400)

    expect(response.body.error).toBe("Invalid parameters")
  })

  test("Should fail with missing direction", async () => {
    const response = await api
      .put(`/api/presentation/${testPresentationId}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 1 })
      .expect(400)

    expect(response.body.error).toBe("Invalid parameters")
  })

  test("Should handle invalid presentation ID", async () => {
    const fakeId = new mongoose.Types.ObjectId()
    const response = await api
      .put(`/api/presentation/${fakeId}/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 1, direction: "right" })
      .expect(404)

    expect(response.body.error).toBe("presentation not found")
  })

  test("Should not work without authorization", async () => {
    const response = await api
      .put(`/api/presentation/${testPresentationId}/shiftIndexes`)
      .send({ startIndex: 1, direction: "right" })
      .expect(401)

    expect(response.body.error).toBe("authentication required")
  })

  test("Should return 400 with invalid id", async () => {
    const response = await api
      .put(`/api/presentation/invalid-id/shiftIndexes`)
      .set("Authorization", authHeader)
      .send({ startIndex: 1, direction: "right" })
      .expect(400)

    expect(response.body.error).toBe("malformatted id")
  })
})

describe("MRU (Most Recently Used) sorting", () => {
  let user: any
  let presentation1: any
  let presentation2: any
  let presentation3: any
  let authHeader: any

  beforeEach(async () => {
    // Create test user
    user = new User({
      username: "testuser1",
      passwordHash: await generateHash("testpassword"),
    })
    await user.save()

    // Create test presentations
    presentation1 = new Presentation({
      name: "Presentation 1",
      user: user.id,
    })
    await presentation1.save()

    presentation2 = new Presentation({
      name: "Presentation 2",
      user: user.id,
    })
    await presentation2.save()

    presentation3 = new Presentation({
      name: "Presentation 3",
      user: user.id,
    })
    await presentation3.save()

    // Login and get auth token
    const loginRes = await api
      .post("/api/login")
      .send({ username: "testuser1", password: "testpassword" })

    authHeader = `Bearer ${loginRes.body.token}`
  })

  afterEach(async () => {
    await User.deleteMany({})
    await Presentation.deleteMany({})
  })

  test("lastUsed is updated when presentation is accessed", async () => {
    const beforeTime = new Date()

    await api
      .get(`/api/presentation/${presentation1.id}`)
      .set("Authorization", authHeader)
      .expect(200)

    const updatedPresentation = await Presentation.findById(presentation1.id)
    const afterTime = new Date()

    expect(updatedPresentation.lastUsed).toBeDefined()
    expect(updatedPresentation.lastUsed.getTime()).toBeGreaterThanOrEqual(
      beforeTime.getTime()
    )
    expect(updatedPresentation.lastUsed.getTime()).toBeLessThanOrEqual(
      afterTime.getTime()
    )
  })

  test("presentations are sorted by lastUsed in descending order", async () => {
    // Access presentations in order: 1, 2, 3
    const response1 = await api
      .get(`/api/presentation/${presentation1.id}`)
      .set("Authorization", authHeader)
      .expect(200)

    // Add small delay to ensure different timestamps
    await new Promise((resolve) => setTimeout(resolve, 100))

    const response2 = await api
      .get(`/api/presentation/${presentation2.id}`)
      .set("Authorization", authHeader)
      .expect(200)

    await new Promise((resolve) => setTimeout(resolve, 100))

    await api
      .get(`/api/presentation/${presentation3.id}`)
      .set("Authorization", authHeader)
      .expect(200)

    // Fetch presentations list
    const response = await api
      .get("/api/home")
      .set("Authorization", authHeader)
      .expect(200)

    // Should be in order: 3, 2, 1 (most recently used first)
    expect(response.body[0].id).toBe(presentation3.id)
    expect(response.body[1].id).toBe(presentation2.id)
    expect(response.body[2].id).toBe(presentation1.id)
  })

  test("recently used presentation moves to top", async () => {
    // Access all presentations
    await api
      .get(`/api/presentation/${presentation1.id}`)
      .set("Authorization", authHeader)
      .expect(200)

    await new Promise((resolve) => setTimeout(resolve, 100))

    await api
      .get(`/api/presentation/${presentation2.id}`)
      .set("Authorization", authHeader)
      .expect(200)

    await new Promise((resolve) => setTimeout(resolve, 100))

    await api
      .get(`/api/presentation/${presentation3.id}`)
      .set("Authorization", authHeader)
      .expect(200)

    // Now access presentation1 again
    await new Promise((resolve) => setTimeout(resolve, 100))

    await api
      .get(`/api/presentation/${presentation1.id}`)
      .set("Authorization", authHeader)
      .expect(200)

    // Fetch presentations list again
    const response = await api
      .get("/api/home")
      .set("Authorization", authHeader)
      .expect(200)

    // presentation1 should now be at the top
    expect(response.body[0].id).toBe(presentation1.id)
    expect(response.body[1].id).toBe(presentation3.id)
    expect(response.body[2].id).toBe(presentation2.id)
  })

  test("createdAt and updatedAt are set correctly", async () => {
    const beforeCreate = new Date()

    const newPresentation = new Presentation({
      name: "New Presentation",
      user: user.id,
    })
    await newPresentation.save()

    const afterCreate = new Date()

    expect(newPresentation.createdAt).toBeDefined()
    expect(newPresentation.updatedAt).toBeDefined()
    expect(newPresentation.createdAt.getTime()).toBeGreaterThanOrEqual(
      beforeCreate.getTime()
    )
    expect(newPresentation.createdAt.getTime()).toBeLessThanOrEqual(
      afterCreate.getTime()
    )
    expect(newPresentation.updatedAt).toEqual(newPresentation.createdAt)
  })

  test("only current user's presentations are affected by MRU sorting", async () => {
    // Create another user
    const user2 = new User({
      username: "testuser2",
      passwordHash: await generateHash("testpassword"),
    })
    await user2.save()

    // Create presentation for user2
    const user2Presentation = new Presentation({
      name: "User2 Presentation",
      user: user2.id,
    })
    await user2Presentation.save()

    // Access user1's presentations
    await api
      .get(`/api/presentation/${presentation1.id}`)
      .set("Authorization", authHeader)
      .expect(200)

    // Fetch user1's presentations
    const user1Response = await api
      .get("/api/home")
      .set("Authorization", authHeader)
      .expect(200)

    // Should only contain user1's presentations
    expect(user1Response.body.length).toBe(3)
    expect(
      user1Response.body.every((p: any) => p.user === user.id.toString())
    ).toBe(true)
  })
})

describe("Presentation model cue layer validation", () => {
  let user: any

  beforeEach(async () => {
    await User.deleteMany({})
    await Presentation.deleteMany({})

    user = new User({
      username: "layer-validation-user",
      passwordHash: "test-password-hash",
    })
    await user.save()
  })

  test("rejects a visual cue with a layer out of range", async () => {
    const presentation = new Presentation({
      name: "Invalid Visual Layer Presentation",
      user: user._id,
      screenCount: 2,
      cues: [
        { cueType: "visual", index: 0, screen: 1, layer: 3, name: "Bad Layer" },
      ],
    })

    let caughtError
    try {
      await presentation.save()
    } catch (err) {
      caughtError = err
    }

    expect(caughtError).toBeDefined()
    expect(caughtError.errors["cues.layer"]).toBeDefined()
  })

  test("rejects an audio cue with a layer out of range", async () => {
    const presentation = new Presentation({
      name: "Invalid Audio Layer Presentation",
      user: user._id,
      screenCount: 2,
      cues: [
        {
          cueType: "audio",
          index: 0,
          screen: 3,
          layer: 2,
          name: "Bad Audio Layer",
        },
      ],
    })

    let caughtError
    try {
      await presentation.save()
    } catch (err) {
      caughtError = err
    }

    expect(caughtError).toBeDefined()
    expect(caughtError.errors["cues.layer"]).toBeDefined()
  })

  test("accepts a cue with a layer within range", async () => {
    const presentation = new Presentation({
      name: "Valid Layer Presentation",
      user: user._id,
      screenCount: 2,
      cues: [
        {
          cueType: "visual",
          index: 0,
          screen: 1,
          layer: 2,
          name: "Good Layer",
        },
      ],
    })

    await expect(presentation.save()).resolves.toBeDefined()
  })
})

describe("Multi-screen image spanning (spanScreens)", () => {
  let spanAuthHeader: any
  let spanPresentationId: any

  beforeEach(async () => {
    await User.deleteMany({})
    await Presentation.deleteMany({})

    await api
      .post("/api/signup")
      .send({ username: "spanuser", password: "spanpassword" })
    const loginResponse = await api
      .post("/api/login")
      .send({ username: "spanuser", password: "spanpassword" })
    spanAuthHeader = `Bearer ${loginResponse.body.token}`

    const homeResponse = await api
      .post("/api/home")
      .set("Authorization", spanAuthHeader)
      .send({ name: "Span test presentation", screenCount: 3 })
    spanPresentationId = homeResponse.body.id
  })

  const createSpanCue = async (screen: any, spanScreens: any, index = 0) =>
    api
      .put(`/api/presentation/${spanPresentationId}`)
      .set("Authorization", spanAuthHeader)
      .attach("image", mockImageBuffer, "mock_image.png")
      .field("index", index)
      .field("cueName", "Span cue")
      .field("screen", screen)
      .field("spanScreens", JSON.stringify(spanScreens))

  test("creates a cue spanning multiple screens", async () => {
    const response = await createSpanCue(1, [1, 2, 3])
    expect(response.status).toBe(200)

    const cue = response.body.cues.find((c: any) => c.name === "Span cue")
    expect(cue.spanScreens).toEqual([1, 2, 3])
  })

  // createSpanCue awaits, so framing tests build their own request.
  const spanCueRequest = (screen: any, spanScreens: any, index = 0) =>
    api
      .put(`/api/presentation/${spanPresentationId}`)
      .set("Authorization", spanAuthHeader)
      .attach("image", mockImageBuffer, "mock_image.png")
      .field("index", index)
      .field("cueName", "Span cue")
      .field("screen", screen)
      .field("spanScreens", JSON.stringify(spanScreens))

  test("stores the framing sent with a span", async () => {
    const response = await spanCueRequest(1, [1, 2])
      .field("spanFill", "contain")
      .field("spanPosition", "bottom-right")
    expect(response.status).toBe(200)

    const cue = response.body.cues.find((c: any) => c.name === "Span cue")
    expect(cue.spanFill).toBe("contain")
    expect(cue.spanPosition).toBe("bottom-right")
  })

  test("leaves the framing unset when the cue doesn't span", async () => {
    const response = await api
      .put(`/api/presentation/${spanPresentationId}`)
      .set("Authorization", spanAuthHeader)
      .attach("image", mockImageBuffer, "mock_image.png")
      .field("index", 0)
      .field("cueName", "Span cue")
      .field("screen", 1)
      .field("spanFill", "contain")
      .field("spanPosition", "top")
    expect(response.status).toBe(200)

    const cue = response.body.cues.find((c: any) => c.name === "Span cue")
    expect(cue.spanFill).toBeUndefined()
    expect(cue.spanPosition).toBeUndefined()
  })

  test("rejects a framing value outside the allowed set", async () => {
    const response = await spanCueRequest(1, [1, 2]).field(
      "spanFill",
      "stretch"
    )
    expect(response.status).toBe(400)
  })

  test("rejects a position outside the allowed set", async () => {
    const response = await spanCueRequest(1, [1, 2]).field(
      "spanPosition",
      "middle"
    )
    expect(response.status).toBe(400)
  })

  test("rejects spanScreens that don't include the cue's own screen", async () => {
    const response = await createSpanCue(1, [2, 3])
    expect(response.status).toBe(400)
  })

  test("rejects spanScreens with duplicate entries", async () => {
    const response = await createSpanCue(1, [1, 2, 2])
    expect(response.status).toBe(400)
  })

  test("rejects spanScreens referencing a screen beyond screenCount", async () => {
    const response = await createSpanCue(1, [1, 2, 5])
    expect(response.status).toBe(400)
  })

  test("rejects a single-element spanScreens", async () => {
    const response = await createSpanCue(1, [1])
    expect(response.status).toBe(400)
  })

  test("rejects spanScreens on an audio cue", async () => {
    const response = await api
      .put(`/api/presentation/${spanPresentationId}`)
      .set("Authorization", spanAuthHeader)
      .attach("image", mockAudioBuffer, {
        filename: "mock_audio.mp3",
        contentType: "audio/mpeg",
      })
      .field("index", 0)
      .field("cueName", "Span audio")
      .field("screen", 4) // audio row = screenCount + 1
      .field("spanScreens", JSON.stringify([4, 5]))

    expect(response.status).toBe(400)
  })

  test("rejects a cue placed on a screen already covered by another cue's span, at the same index/layer", async () => {
    await createSpanCue(1, [1, 2, 3])

    const response = await api
      .put(`/api/presentation/${spanPresentationId}`)
      .set("Authorization", spanAuthHeader)
      .field("index", 0)
      .field("cueName", "Conflicting cue")
      .field("screen", 2)

    expect(response.status).toBe(400)
  })

  test("allows a cue on the same screen at a different index (no conflict)", async () => {
    await createSpanCue(1, [1, 2, 3])

    const response = await api
      .put(`/api/presentation/${spanPresentationId}`)
      .set("Authorization", spanAuthHeader)
      .field("index", 1)
      .field("cueName", "Non-conflicting cue")
      .field("screen", 2)

    expect(response.status).toBe(200)
  })

  test("preserves spanScreens when an unrelated field is updated without mentioning it", async () => {
    const createResponse = await createSpanCue(1, [1, 2, 3])
    const cueId = createResponse.body.cues.find(
      (c: any) => c.name === "Span cue"
    )._id

    const response = await api
      .put(`/api/presentation/${spanPresentationId}/${cueId}`)
      .set("Authorization", spanAuthHeader)
      .field("index", 0)
      .field("cueName", "Span cue renamed")
      .field("screen", 1)

    expect(response.status).toBe(200)
    expect(response.body.spanScreens).toEqual([1, 2, 3])
  })

  test("clears spanScreens when the cue's screen changes without a new spanScreens", async () => {
    const createResponse = await createSpanCue(1, [1, 2, 3])
    const cueId = createResponse.body.cues.find(
      (c: any) => c.name === "Span cue"
    )._id

    const response = await api
      .put(`/api/presentation/${spanPresentationId}/${cueId}`)
      .set("Authorization", spanAuthHeader)
      .field("index", 0)
      .field("cueName", "Span cue moved")
      .field("screen", 2)

    expect(response.status).toBe(200)
    expect(response.body.spanScreens).toBeUndefined()
  })

  test("clears spanScreens when explicitly sent as an empty array", async () => {
    const createResponse = await createSpanCue(1, [1, 2, 3])
    const cueId = createResponse.body.cues.find(
      (c: any) => c.name === "Span cue"
    )._id

    const response = await api
      .put(`/api/presentation/${spanPresentationId}/${cueId}`)
      .set("Authorization", spanAuthHeader)
      .field("index", 0)
      .field("cueName", "Span cue cleared")
      .field("screen", 1)
      .field("spanScreens", JSON.stringify([]))

    expect(response.status).toBe(200)
    expect(response.body.spanScreens).toBeUndefined()
  })

  test("truncates a surviving cue's spanScreens when screenCount shrinks", async () => {
    await createSpanCue(1, [1, 2, 3])

    await api
      .put(`/api/presentation/${spanPresentationId}/screenCount`)
      .set("Authorization", spanAuthHeader)
      .send({ screenCount: 2 })
      .expect(200)

    const response = await api
      .get(`/api/presentation/${spanPresentationId}`)
      .set("Authorization", spanAuthHeader)

    const cue = response.body.cues.find((c: any) => c.name === "Span cue")
    expect(cue.spanScreens).toEqual([1, 2])
  })

  test("clears spanScreens on a swapped cue", async () => {
    const spanResponse = await createSpanCue(1, [1, 2, 3])
    const spanCue = spanResponse.body.cues.find(
      (c: any) => c.name === "Span cue"
    )

    const otherResponse = await api
      .put(`/api/presentation/${spanPresentationId}`)
      .set("Authorization", spanAuthHeader)
      .field("index", 3)
      .field("cueName", "Swap partner")
      .field("screen", 2)
    const otherCue = otherResponse.body.cues.find(
      (c: any) => c.name === "Swap partner"
    )

    const response = await api
      .put(`/api/presentation/${spanPresentationId}/swapCues`)
      .set("Authorization", spanAuthHeader)
      .send({
        firstCueId: spanCue._id,
        secondCueId: otherCue._id,
        firstIndex: otherCue.index,
        firstScreen: otherCue.screen,
        firstLayer: 0,
        secondIndex: spanCue.index,
        secondScreen: spanCue.screen,
        secondLayer: 0,
      })

    expect(response.status).toBe(200)
    expect(response.body.firstCue.spanScreens).toBeUndefined()
  })
})

describe("Media library (media pool)", () => {
  let mediaAuthHeader: any
  let mediaPresentationId: any

  beforeEach(async () => {
    S3Mock.reset()
    S3Mock.on(PutObjectCommand).resolves({})
    S3Mock.on(DeleteObjectCommand).resolves({})
    S3Mock.on(HeadObjectCommand).resolves({
      ContentType: "image/png",
      ContentLength: mockImageBuffer.length,
    })

    await User.deleteMany({})
    await Presentation.deleteMany({})

    await api
      .post("/api/signup")
      .send({ username: "mediauser", password: "mediapassword" })
    const loginResponse = await api
      .post("/api/login")
      .send({ username: "mediauser", password: "mediapassword" })
    mediaAuthHeader = `Bearer ${loginResponse.body.token}`

    const homeResponse = await api
      .post("/api/home")
      .set("Authorization", mediaAuthHeader)
      .send({ name: "Media test presentation", screenCount: 3 })
    mediaPresentationId = homeResponse.body.id
  })

  const uploadMedia = async (filename = "mock_image.png") =>
    api
      .post(`/api/presentation/${mediaPresentationId}/media`)
      .set("Authorization", mediaAuthHeader)
      .attach("file", mockImageBuffer, filename)

  const createCueFromMedia = async (mediaId: any, index = 0, screen = 1) =>
    api
      .put(`/api/presentation/${mediaPresentationId}`)
      .set("Authorization", mediaAuthHeader)
      .field("index", index)
      .field("cueName", "From library")
      .field("screen", screen)
      .field("mediaId", mediaId)

  test("uploads a file to the library and stores it under presentationId/mediaId", async () => {
    const response = await uploadMedia()

    expect(response.status).toBe(201)
    expect(response.body.id).toBeDefined()
    expect(response.body.name).toBe("mock_image.png")
    expect(response.body.type).toBe("image/png")
    expect(response.body.url).toContain(response.body.id)

    const puts = S3Mock.commandCalls(PutObjectCommand)
    expect(puts).toHaveLength(1)
    expect(puts[0].args[0].input.Key).toBe(
      `${mediaPresentationId}/${response.body.id}`
    )
  })

  test("returns the library, signed, from GET /:id so it survives a reload", async () => {
    const uploaded = await uploadMedia()

    const response = await api
      .get(`/api/presentation/${mediaPresentationId}`)
      .set("Authorization", mediaAuthHeader)

    expect(response.status).toBe(200)
    expect(response.body.media).toHaveLength(1)
    expect(response.body.media[0].id).toBe(uploaded.body.id)
    expect(response.body.media[0].url).toContain(uploaded.body.id)
  })

  test("rejects an upload with no file", async () => {
    const response = await api
      .post(`/api/presentation/${mediaPresentationId}/media`)
      .set("Authorization", mediaAuthHeader)

    expect(response.status).toBe(400)
  })

  test("rejects a disallowed filetype", async () => {
    const response = await api
      .post(`/api/presentation/${mediaPresentationId}/media`)
      .set("Authorization", mediaAuthHeader)
      .attach("file", Buffer.from("not media"), {
        filename: "notes.txt",
        contentType: "text/plain",
      })

    expect(response.status).toBe(400)
  })

  test("creates a cue from a library entry without uploading a second object", async () => {
    const uploaded = await uploadMedia()
    const putsAfterUpload = S3Mock.commandCalls(PutObjectCommand).length

    const response = await createCueFromMedia(uploaded.body.id)

    expect(response.status).toBe(200)
    const cue = response.body.cues.find((c: any) => c.name === "From library")
    // Same id as the library entry => same S3 key => one object, shared.
    expect(cue.file.id).toBe(uploaded.body.id)
    expect(cue.file.url).toContain(uploaded.body.id)
    expect(S3Mock.commandCalls(PutObjectCommand)).toHaveLength(putsAfterUpload)
  })

  test("rejects a cue referencing a media id that is not in this presentation", async () => {
    const response = await createCueFromMedia("deadbeefdeadbeef")

    expect(response.status).toBe(404)
  })

  test("keeps the stored object when a cue created from the library is deleted", async () => {
    const uploaded = await uploadMedia()
    const created = await createCueFromMedia(uploaded.body.id)
    const cue = created.body.cues.find((c: any) => c.name === "From library")

    const response = await api
      .delete(`/api/presentation/${mediaPresentationId}/${cue._id}`)
      .set("Authorization", mediaAuthHeader)

    expect(response.status).toBe(200)
    expect(S3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0)

    const presentation = await Presentation.findById(mediaPresentationId)
    expect(presentation.media).toHaveLength(1)
    expect(presentation.media[0].id).toBe(uploaded.body.id)
  })

  test("removing a library entry also removes the cues built from it", async () => {
    const uploaded = await uploadMedia()
    const created = await createCueFromMedia(uploaded.body.id)
    const cue = created.body.cues.find((c: any) => c.name === "From library")

    const response = await api
      .delete(
        `/api/presentation/${mediaPresentationId}/media/${uploaded.body.id}`
      )
      .set("Authorization", mediaAuthHeader)

    expect(response.status).toBe(200)
    expect(response.body.deletedCueIds).toEqual([cue._id])

    // The cue shared the entry's object, so nothing could have kept it working.
    const deletes = S3Mock.commandCalls(DeleteObjectCommand)
    expect(deletes).toHaveLength(1)
    expect(deletes[0].args[0].input.Key).toBe(
      `${mediaPresentationId}/${uploaded.body.id}`
    )

    const presentation = await Presentation.findById(mediaPresentationId)
    expect(presentation.media).toHaveLength(0)
    expect(presentation.cues).toHaveLength(0)
  })

  test("removes every cue built from the entry, not just the first", async () => {
    const uploaded = await uploadMedia()
    await createCueFromMedia(uploaded.body.id, 0, 1)
    await createCueFromMedia(uploaded.body.id, 1, 2)

    const response = await api
      .delete(
        `/api/presentation/${mediaPresentationId}/media/${uploaded.body.id}`
      )
      .set("Authorization", mediaAuthHeader)

    expect(response.status).toBe(200)
    expect(response.body.deletedCueIds).toHaveLength(2)

    const presentation = await Presentation.findById(mediaPresentationId)
    expect(presentation.cues).toHaveLength(0)
  })

  test("deletes the stored object when an unused library entry is removed", async () => {
    const uploaded = await uploadMedia()

    const response = await api
      .delete(
        `/api/presentation/${mediaPresentationId}/media/${uploaded.body.id}`
      )
      .set("Authorization", mediaAuthHeader)

    expect(response.status).toBe(200)
    expect(response.body.deletedCueIds).toEqual([])
    const deletes = S3Mock.commandCalls(DeleteObjectCommand)
    expect(deletes).toHaveLength(1)
    expect(deletes[0].args[0].input.Key).toBe(
      `${mediaPresentationId}/${uploaded.body.id}`
    )
  })

  test("returns 404 for an unknown library entry", async () => {
    const response = await api
      .delete(`/api/presentation/${mediaPresentationId}/media/deadbeefdeadbeef`)
      .set("Authorization", mediaAuthHeader)

    expect(response.status).toBe(404)
  })

  test("still deletes the object of a cue uploaded the legacy way", async () => {
    const created = await api
      .put(`/api/presentation/${mediaPresentationId}`)
      .set("Authorization", mediaAuthHeader)
      .attach("image", mockImageBuffer, "mock_image.png")
      .field("index", 0)
      .field("cueName", "Legacy cue")
      .field("screen", 1)

    const cue = created.body.cues.find((c: any) => c.name === "Legacy cue")

    await api
      .delete(`/api/presentation/${mediaPresentationId}/${cue._id}`)
      .set("Authorization", mediaAuthHeader)

    const deletes = S3Mock.commandCalls(DeleteObjectCommand)
    expect(deletes).toHaveLength(1)
    expect(deletes[0].args[0].input.Key).toBe(
      `${mediaPresentationId}/${cue.file.id}`
    )
  })

  test("rejects an audio library entry dropped on a visual screen", async () => {
    const uploaded = await api
      .post(`/api/presentation/${mediaPresentationId}/media`)
      .set("Authorization", mediaAuthHeader)
      .attach("file", mockAudioBuffer, {
        filename: "mock_audio.mp3",
        contentType: "audio/mpeg",
      })

    const response = await createCueFromMedia(uploaded.body.id, 0, 1)

    expect(response.status).toBe(400)
  })

  test("removes library objects when the presentation is deleted", async () => {
    const uploaded = await uploadMedia()
    await createCueFromMedia(uploaded.body.id)

    const response = await api
      .delete(`/api/presentation/${mediaPresentationId}`)
      .set("Authorization", mediaAuthHeader)

    expect(response.status).toBe(204)
    const deletedKeys = S3Mock.commandCalls(DeleteObjectCommand).map(
      (call: any) => call.args[0].input.Key
    )
    expect(deletedKeys).toContain(`${mediaPresentationId}/${uploaded.body.id}`)
  })
})

afterAll(async () => {
  await mongoose.connection.close()
})
