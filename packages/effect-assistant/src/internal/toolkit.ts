import * as AiError from "effect/ai/AiError"
import * as Prompt from "effect/ai/Prompt"
import type * as Tool from "effect/ai/Tool"
import type * as Toolkit from "effect/ai/Toolkit"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as ErrorReporter from "effect/ErrorReporter"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Record from "effect/Record"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import type * as AssistantEvent from "../AssistantEvent.ts"
import { AssistantToolCall } from "../AssistantToolCall.ts"
import * as ToolFailure from "../ToolFailure.ts"
import { ModelView } from "../ToolResult.ts"
import { toJson } from "./schema.ts"
import * as Uuid from "./uuid.ts"

/** @internal */
export interface CallResult {
  readonly outcome: AssistantEvent.ToolOutcome
  readonly result: Schema.Json
  readonly reason?: string | undefined
  readonly full?: Schema.Json | undefined
  readonly modelOutput?: ReadonlyArray<Prompt.ToolModelOutputPart> | undefined
  readonly resultId?: string | undefined
}

// Apps give the loop native toolkits; these are what the loop makes of them, merged with its own.
/** @internal */
export interface Tools<out R = never> {
  readonly definitions: ReadonlyArray<Tool.Any>
  readonly run: (call: AssistantEvent.ToolCallPart) => Effect.Effect<CallResult, never, R>
  // Whether the call waits for the user's approval instead of running: its tool's `needsApproval`.
  readonly needsApproval: (
    call: AssistantEvent.ToolCallPart,
    history: ReadonlyArray<Prompt.Message>
  ) => Effect.Effect<boolean, never, R>
}

/** @internal */
export type ToolServices<T extends Record<string, Tool.Any>> =
  | Exclude<Tool.HandlerServices<T[keyof T]>, AssistantToolCall>
  // Already in the handlers' services; stated for the loop, which decodes params to ask `needsApproval`.
  | T[keyof T]["parametersSchema"]["DecodingServices"]

const encodeFailure = Schema.encodeSync(ToolFailure.ToolFailure)

/** @internal */
export const failed = (message: string, reason: string): CallResult => ({
  outcome: "failure",
  result: toJson(encodeFailure(new ToolFailure.ToolFailure({ message, reason }))),
  reason
})

const decodeReason = Schema.decodeUnknownOption(Schema.Struct({ reason: Schema.String }))

const decodeTag = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }))

const failure = (result: Schema.Json): CallResult => ({
  outcome: "failure",
  result,
  reason: Option.getOrUndefined(
    Option.orElse(
      Option.map(decodeReason(result), ({ reason }) => reason),
      () => Option.map(decodeTag(result), ({ _tag }) => _tag)
    )
  )
})

const hasTool = <T extends Record<string, Tool.Any>>(
  toolkit: { readonly tools: T },
  name: PropertyKey
): name is keyof T => Object.hasOwn(toolkit.tools, name)

/** @internal */
export const needingApproval = (definitions: ReadonlyArray<Tool.Any>): ReadonlyArray<string> =>
  definitions.flatMap((tool) => (tool.needsApproval === undefined || tool.needsApproval === false ? [] : [tool.name]))

// With noUncheckedIndexedAccess, an index doesn't narrow on `hasTool`.
const toolNamed = (toolkit: { readonly tools: Record<string, Tool.Any> }, name: string): Tool.Any | undefined =>
  Object.hasOwn(toolkit.tools, name) ? toolkit.tools[name] : undefined

// Params that don't fit the tool don't wait: the call runs, and fails with why.
const needsApprovalNative = Effect.fnUntraced(function* <T extends Record<string, Tool.Any>>(
  toolkit: { readonly tools: T },
  call: AssistantEvent.ToolCallPart,
  history: ReadonlyArray<Prompt.Message>
): Effect.fn.Return<boolean, never, ToolServices<T>> {
  const tool = toolNamed(toolkit, call.name)
  const needs = tool?.needsApproval

  if (tool === undefined || needs === undefined || Predicate.isBoolean(needs)) return needs === true

  return yield* Effect.gen(function* () {
    const params = yield* Schema.decodeUnknownEffect(tool.parametersSchema)(yield* repairParams(tool, call.params))
    const decided = needs(params, { toolCallId: call.id, messages: history })

    return Effect.isEffect(decided) ? yield* decided : decided
  }).pipe(Effect.orElseSucceed(() => false))
})

const parseJsonValue = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([Schema.Record(Schema.String, Schema.Json), Schema.Array(Schema.Json)]))
)

// Models sometimes write an object or list parameter as a JSON string. When the params don't decode as written but do
// with those strings parsed, the call gets the parsed ones.
const repairParams = Effect.fnUntraced(function* (tool: Tool.Any | undefined, params: Schema.Json) {
  if (tool === undefined) return params

  const decodes = (candidate: Schema.Json) =>
    Schema.decodeUnknownEffect(tool.parametersSchema)(candidate).pipe(Effect.isSuccess)

  const parsed = Option.map(
    decodeJsonObject(params),
    Record.map((value): Schema.Json =>
      Predicate.isString(value) ? Option.getOrElse(parseJsonValue(value), () => value) : value
    )
  )

  if (Option.isNone(parsed) || (yield* decodes(params))) return params

  return (yield* decodes(parsed.value)) ? parsed.value : params
})

// Every failure is the call's result, for the model to read. With `failureMode: "return"` the toolkit encodes the
// tool's own failure with its schema first. A handler that dies is reported, and the model reads that the call
// failed, so one broken tool doesn't end the turn.
/** @internal */
export const runNative = Effect.fnUntraced(function* <T extends Record<string, Tool.Any>>(
  toolkit: Toolkit.WithHandler<T>,
  call: AssistantEvent.ToolCallPart
): Effect.fn.Return<CallResult, never, ToolServices<T>> {
  const name: PropertyKey = call.name

  if (!hasTool(toolkit, name)) return failed(`No tool named ${call.name}.`, "ToolNotFoundError")

  const params = yield* repairParams(toolNamed(toolkit, call.name), call.params)

  return yield* Effect.gen(function* () {
    const results = yield* toolkit.handle<keyof T>(name, params, call.id)
    const last = yield* Stream.runLast(Stream.filter(results, (result) => !result.preliminary))

    const view = Option.flatMap(Option.fromUndefinedOr(toolNamed(toolkit, call.name)), (tool) =>
      Context.getOption(tool.annotations, ModelView)
    )

    return Option.match(last, {
      onNone: () => failed(`${call.name} returned no result.`, "NoResult"),
      onSome: (result): CallResult => {
        if (result.isFailure) return failure(toJson(result.encodedResult))

        const full = toJson(result.encodedResult)

        if (result.modelOutput !== undefined) {
          return { outcome: "success", result: full, modelOutput: result.modelOutput }
        }

        return Option.match(view, {
          onNone: () => ({ outcome: "success", result: full }),
          onSome: (read) => ({ outcome: "success", result: toJson(read(result.result)), full })
        })
      }
    })
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        AiError.isAiError(error) ? failed(error.reason.message, error.reason._tag) : failure(toJson(error))
      )
    ),
    Effect.catchDefect((defect) =>
      ErrorReporter.report(Cause.die(defect)).pipe(
        Effect.as(failed(`${call.name} failed unexpectedly; it may work if tried later.`, "UnexpectedError"))
      )
    ),
    Effect.provideService(AssistantToolCall, { callId: call.id, tool: call.name })
  )
})

/** @internal */
export const fromWithHandler = <T extends Record<string, Tool.Any>>(
  toolkit: Toolkit.WithHandler<T>
): Tools<ToolServices<T>> => ({
  definitions: Object.values(toolkit.tools),
  run: (call) => runNative(toolkit, call),
  needsApproval: (call, history) => needsApprovalNative(toolkit, call, history)
})

/** @internal */
export const fromToolkit = <T extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<T>
): Tools<ToolServices<T> | Tool.HandlersFor<T>> => ({
  definitions: Object.values(toolkit.tools),
  run: Effect.fnUntraced(function* (call) {
    return yield* runNative(yield* toolkit, call)
  }),
  needsApproval: (call, history) => needsApprovalNative(toolkit, call, history)
})

/** @internal */
export const fromToolkitOrEmpty = <T extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<T> | undefined
): Tools<ToolServices<T> | Tool.HandlersFor<T>> => (toolkit === undefined ? empty : fromToolkit(toolkit))

/** @internal */
export const empty: Tools = {
  definitions: [],
  run: (call) => Effect.succeed(failed(`No tool named ${call.name}.`, "ToolNotFoundError")),
  needsApproval: () => Effect.succeed(false)
}

/** @internal */
export const merge = <A, B>(self: Tools<A>, that: Tools<B>): Tools<A | B> => {
  const inSelf = (call: AssistantEvent.ToolCallPart) => self.definitions.some((tool) => tool.name === call.name)

  return {
    definitions: [...self.definitions, ...that.definitions],
    run: (call) => (inSelf(call) ? self.run(call) : that.run(call)),
    needsApproval: (call, history) =>
      inSelf(call) ? self.needsApproval(call, history) : that.needsApproval(call, history)
  }
}

// Short, for the model to copy, and from the call: a call run again after a crash keeps its id.
/** @internal */
export const resultIdOf = (callId: string): string => `r-${Uuid.fromKey(`result:${callId}`).slice(0, 8)}`

const decodeJsonObject = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

const decodeJsonObjectFromString = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
)

const modelOutputWithResultId = (
  parts: ReadonlyArray<Prompt.ToolModelOutputPart>,
  resultId: string
): ReadonlyArray<Prompt.ToolModelOutputPart> => {
  if (parts.length === 1 && parts[0]?.type === "text") {
    const parsed = decodeJsonObjectFromString(parts[0].text)

    if (Option.isSome(parsed)) {
      return [Prompt.textPart({ text: JSON.stringify({ resultId, ...parsed.value }) })]
    }
  }

  return [Prompt.textPart({ text: `resultId: ${resultId}` }), ...parts]
}

const withResultId = (result: CallResult, resultId: string): CallResult => {
  if (result.outcome === "failure") return result

  const read = result.result
  const fields = Array.isArray(read) ? Option.none() : decodeJsonObject(read)

  const modelOutput =
    result.modelOutput === undefined ? undefined : modelOutputWithResultId(result.modelOutput, resultId)

  return {
    ...result,
    result: Option.match(fields, {
      onNone: () => ({ resultId, result: read }),
      onSome: (object) => ({ resultId, ...object })
    }),
    full: result.full ?? read,
    modelOutput,
    resultId
  }
}

// The results of tools the assistant's blocks show get an id the model passes to show one.
/** @internal */
export const showing = <R>(tools: Tools<R>, names: ReadonlySet<string>): Tools<R> =>
  names.size === 0
    ? tools
    : {
        ...tools,
        run: (call) =>
          names.has(call.name)
            ? Effect.map(tools.run(call), (result) => withResultId(result, resultIdOf(call.id)))
            : tools.run(call)
      }

// A turn's own services, for a loop the app writes.
/** @internal */
export const provide = <R>(tools: Tools<R>, context: Context.Context<R>): Tools => ({
  definitions: tools.definitions,
  run: (call) => Effect.provideContext(tools.run(call), context),
  needsApproval: (call, history) => Effect.provideContext(tools.needsApproval(call, history), context)
})

/** @internal */
export const duplicateNames = (tools: Tools<unknown>): ReadonlyArray<string> => {
  const names = tools.definitions.map((tool) => tool.name)

  return names.filter((name, i) => names.indexOf(name) !== i)
}

// The same tools are offered, so the prompt doesn't change.
/** @internal */
export const runOnly = <R>(tools: Tools<R>, names: ReadonlyArray<string>, message: string): Tools<R> => ({
  definitions: tools.definitions,
  run: (call) => (names.includes(call.name) ? tools.run(call) : Effect.succeed(failed(message, "NotNow"))),
  // Refused like any other call it doesn't run.
  needsApproval: () => Effect.succeed(false)
})
