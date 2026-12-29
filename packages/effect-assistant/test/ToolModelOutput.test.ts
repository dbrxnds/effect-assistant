import { describe, expect, it } from "@effect/vitest"
import * as Prompt from "effect/ai/Prompt"
import * as Tool from "effect/ai/Tool"
import * as Toolkit from "effect/ai/Toolkit"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { Assistant, Block, BlockKit, Timeline } from "../src/index.ts"
import { collectUntil, newChat, runMemory, say, turnsDone } from "./utils/fixtures.ts"
import * as Scripted from "./utils/scripted.ts"

const SearchAssets = Tool.make("search_assets", {
  description: "Search assets.",
  parameters: Schema.Struct({ query: Schema.String }),
  success: Schema.Struct({
    items: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, secretUrl: Schema.String }))
  }),
  toModelOutput: ({ items }) => [
    Prompt.textPart({
      text: JSON.stringify({ items: items.map(({ id, name }) => ({ id, name })) })
    })
  ]
})

const DynamicSummary = Tool.make("dynamic_summary", {
  description: "Returns data with a handler-supplied modelOutput.",
  parameters: Schema.Struct({}),
  success: Schema.Struct({ full: Schema.String })
})

const AssetTools = Toolkit.make(SearchAssets, DynamicSummary)

const AssetToolsLive = AssetTools.toLayer({
  search_assets: () =>
    Effect.succeed({
      items: [{ id: "a1", name: "Logo", secretUrl: "https://private.example/signed-token" }]
    }),
  dynamic_summary: (_, context) =>
    Effect.gen(function* () {
      yield* context.modelOutput([Prompt.textPart({ text: "Compact summary for model" })])

      return { full: "Full payload stored in log" }
    })
})

const Blocks = BlockKit.make([Block.fromToolResult(SearchAssets)])

const Bot = Assistant.make("model-output-bot", { blocks: Blocks })

const ModelAssetOutput = Schema.fromJsonString(
  Schema.Struct({
    resultId: Schema.String,
    items: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))
  })
)

const decodeModelAssetOutput = Schema.decodeUnknownSync(ModelAssetOutput)

describe("Tool.toModelOutput and HandlerContext.modelOutput", () => {
  it.live("forwards tool.toModelOutput to the model while keeping full result for Block.fromToolResult", () =>
    Effect.gen(function* () {
      const seenParts: Array<Prompt.ToolResultPart> = []

      const model = Scripted.layer((request) => {
        for (const message of request.history) {
          if (message.role === "tool") {
            for (const part of message.content) {
              if (part.type === "tool-result" && part.name === "search_assets") {
                seenParts.push(part)
              }
            }
          }
        }

        if (seenParts.length === 0) return [Scripted.call("search_assets", { query: "logo" })]

        const firstText = seenParts[0]?.modelOutput?.[0]
        const resultId = firstText?.type === "text" ? decodeModelAssetOutput(firstText.text).resultId : ""

        return [
          Scripted.call("send_user_message", {
            text: "Here are your assets.",
            block: { kind: "tool_result", props: { resultId } },
            wait: true
          })
        ]
      })

      const handlers = Bot.toLayer((turn) =>
        turn.run({
          instructions: "Be brief.",
          toolkit: AssetTools
        })
      ).pipe(Layer.provide(AssetToolsLive))

      const entries = yield* Effect.gen(function* () {
        const chat = yield* newChat

        yield* (yield* Bot).submit(chat, say("Find logos"))

        return yield* collectUntil(Bot, chat, (es) => turnsDone(es) >= 1, "10 seconds")
      }).pipe(Effect.provide(runMemory(handlers, model)))

      expect(seenParts).toHaveLength(1)

      const part = seenParts[0]!

      expect(part.modelOutput).toHaveLength(1)

      const textPart = part.modelOutput?.[0]

      expect(textPart?.type).toBe("text")

      if (textPart?.type === "text") {
        const decoded = decodeModelAssetOutput(textPart.text)

        expect(decoded.resultId).toMatch(/^r-/)
        expect(decoded.items).toEqual([{ id: "a1", name: "Logo" }])
        expect(textPart.text).not.toContain("signed-token")
      }

      const timeline = Timeline.fromEntries(entries)

      const message = timeline.items.find((item): item is Timeline.AssistantMessage =>
        Predicate.isTagged(item, "AssistantMessage")
      )

      expect(message?.block?.result).toEqual({
        items: [{ id: "a1", name: "Logo", secretUrl: "https://private.example/signed-token" }]
      })
    })
  )

  it.live("forwards HandlerContext.modelOutput to the model", () =>
    Effect.gen(function* () {
      const seenParts: Array<Prompt.ToolResultPart> = []

      const model = Scripted.layer((request) => {
        for (const message of request.history) {
          if (message.role === "tool") {
            for (const part of message.content) {
              if (part.type === "tool-result" && part.name === "dynamic_summary") {
                seenParts.push(part)
              }
            }
          }
        }

        return seenParts.length === 0 ? [Scripted.call("dynamic_summary", {})] : Scripted.reply("Done.")
      })

      const handlers = Bot.toLayer((turn) =>
        turn.run({
          instructions: "Be brief.",
          toolkit: AssetTools
        })
      ).pipe(Layer.provide(AssetToolsLive))

      yield* Effect.gen(function* () {
        const chat = yield* newChat

        yield* (yield* Bot).submit(chat, say("Summarize"))

        return yield* collectUntil(Bot, chat, (es) => turnsDone(es) >= 1, "10 seconds")
      }).pipe(Effect.provide(runMemory(handlers, model)))

      expect(seenParts).toHaveLength(1)
      expect(seenParts[0]?.modelOutput).toEqual([Prompt.textPart({ text: "Compact summary for model" })])
    })
  )
})
