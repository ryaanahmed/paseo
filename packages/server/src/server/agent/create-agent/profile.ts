import type { AgentProfile } from "@getpaseo/protocol/agent-profile";
import type { AgentSessionConfig } from "../agent-sdk-types.js";
import type { LegacyFeatureValues } from "../option-controls.js";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";

type ProfileRequest = Partial<Omit<AgentSessionConfig, "provider">> &
  LegacyFeatureValues & { provider?: string };

/** Resolve a launch profile once; persisted agents keep the resulting snapshot. */
export function resolveAgentProfile<T extends ProfileRequest>(
  config: T,
  profiles: readonly AgentProfile[],
): Omit<T, "featureValues"> & { provider: string } {
  const profile = findAgentProfile(config.profileId, profiles);
  const provider = config.provider ?? profile?.provider;
  if (!provider) {
    throw new Error("Agent creation requires a provider or profileId");
  }

  const { featureValues, ...request } = config;
  const providerOptions = resolveProfileOptions(
    { featureValues, providerOptions: request.providerOptions },
    profile,
  );

  // Undefined request fields must not erase required policy or profile defaults.
  return {
    ...request,
    provider,
    model: request.model ?? profile?.model,
    modeId: request.modeId ?? profile?.modeId,
    thinkingOptionId: request.thinkingOptionId ?? profile?.thinkingOptionId,
    systemPrompt: request.systemPrompt ?? profile?.systemPrompt,
    providerOptions,
    role: request.role ?? profile?.role,
    contextPolicy: structuredClone(request.contextPolicy ?? profile?.contextPolicy),
  };
}

// Request options win over the profile's; older clients still send them as featureValues.
function resolveProfileOptions(
  request: { featureValues?: Record<string, unknown>; providerOptions?: ProviderOptions },
  profile: AgentProfile | undefined,
): ProviderOptions | undefined {
  const requestOptions =
    request.featureValues || request.providerOptions
      ? { ...request.featureValues, ...request.providerOptions }
      : undefined;
  const profileOptions =
    profile?.featureValues || profile?.options
      ? { ...profile.featureValues, ...profile.options }
      : undefined;
  if (!requestOptions && !profileOptions) return undefined;
  return structuredClone({ ...profileOptions, ...requestOptions });
}

function findAgentProfile(profileId: string | undefined, profiles: readonly AgentProfile[]) {
  if (!profileId) return undefined;
  const profile = profiles.find((candidate) => candidate.id === profileId);
  if (!profile) throw new Error(`Agent profile ${profileId} not found`);
  return profile;
}
