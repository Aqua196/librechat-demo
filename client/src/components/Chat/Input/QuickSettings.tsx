import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import keyBy from 'lodash/keyBy';
import * as Ariakit from '@ariakit/react';
import { SlidersHorizontal } from 'lucide-react';
import {
  paramSettings,
  getSettingsKeys,
  getEndpointField,
  applyModelAwareDefaults,
  ReasoningControl,
  ReasoningSupport,
  ReasoningEffort,
} from 'librechat-data-provider';
import type { SettingDefinition, TSetOption } from 'librechat-data-provider';
import { componentMapping } from '~/components/SidePanel/Parameters/components';
import { useGetCapabilitiesQuery, useGetEndpointsQuery } from '~/data-provider';
import { useSetIndexOptions, useLocalize } from '~/hooks';
import { useChatContext } from '~/Providers';

export const QUICK_SETTING_KEYS = new Set([
  'autonomyLevel',
  'reasoning_effort',
  'maxContextTokens',
]);

/** Persists the chosen autonomy level across conversations (fill-missing only:
 * a stored value seeds a conversation that does not set one itself). */
const AUTONOMY_STORAGE_KEY = 'librechat.autonomyLevel';

function useAutonomyPersistence() {
  const { conversation } = useChatContext();
  const { setOption } = useSetIndexOptions();

  useEffect(() => {
    if (conversation?.autonomyLevel != null) {
      return;
    }
    const stored = localStorage.getItem(AUTONOMY_STORAGE_KEY);
    if (stored != null && stored !== '') {
      setOption('autonomyLevel')(stored);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation?.endpoint, conversation?.model]);

  return useMemo((): TSetOption => {
    return (key) => (value) => {
      if (key === 'autonomyLevel') {
        if (value == null || value === '') {
          localStorage.removeItem(AUTONOMY_STORAGE_KEY);
        } else {
          localStorage.setItem(AUTONOMY_STORAGE_KEY, String(value));
        }
      }
      return setOption(key)(value);
    };
  }, [setOption]);
}

/** Renders the quick-setting controls themselves (no trigger/menu chrome) so
 * they can live inside other menus, e.g. the model selector. */
export function QuickSettingsItems() {
  const { conversation } = useChatContext();
  const setOption = useAutonomyPersistence();
  const localize = useLocalize();
  const { data: endpointsConfig = {} } = useGetEndpointsQuery();
  const provider = conversation?.endpoint ?? '';
  const model = conversation?.model ?? '';

  const endpointType = useMemo(
    () => getEndpointField(endpointsConfig, conversation?.endpoint, 'type'),
    [conversation?.endpoint, endpointsConfig],
  );

  /* Capability descriptor, probed server-side via trusted endpoint config.
   * Only custom endpoints (e.g. Ollama) have a probe today. */
  const { data: capabilities } = useGetCapabilitiesQuery(
    endpointType === 'custom' ? provider : undefined,
    model || undefined,
  );
  const reasoning = capabilities?.reasoning;

  /* Model switch: reset reasoning to the model default and drop stale
   * advanced overrides. Autonomy/files/context budget are untouched. */
  const previousModel = useRef(model);
  useEffect(() => {
    if (previousModel.current === model) {
      return;
    }
    previousModel.current = model;
    if (conversation?.reasoning_effort != null) {
      setOption('reasoning_effort')(ReasoningEffort.unset);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model]);

  /* Clear a stale reasoning override once the descriptor resolves it invalid
   * (unsupported, fixed, or a value outside the allowed scale). */
  useEffect(() => {
    const effort = conversation?.reasoning_effort;
    if (reasoning == null || effort == null || effort === '') {
      return;
    }
    const allowed =
      reasoning.support === ReasoningSupport.supported &&
      reasoning.control === ReasoningControl.slider &&
      (reasoning.allowedValues == null || reasoning.allowedValues.includes(effort));
    if (!allowed) {
      setOption('reasoning_effort')(ReasoningEffort.unset);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reasoning, conversation?.reasoning_effort]);

  const quickSettings = useMemo((): SettingDefinition[] => {
    const customParams = endpointsConfig[provider]?.customParams ?? {};
    const [combinedKey, endpointKey] = getSettingsKeys(endpointType ?? provider, model);
    const overriddenEndpointKey = customParams.defaultParamsEndpoint ?? endpointKey;
    const defaultParams = paramSettings[combinedKey] ?? paramSettings[overriddenEndpointKey] ?? [];
    const overriddenParamsMap = keyBy(customParams.paramDefinitions ?? [], 'key');
    const modelAwareParams = applyModelAwareDefaults(
      defaultParams.filter((param) => param != null && QUICK_SETTING_KEYS.has(param.key)),
      overriddenEndpointKey,
      model,
    );
    return (
      modelAwareParams
        .map((param) => (overriddenParamsMap[param.key] as SettingDefinition) ?? param)
        /* Descriptor-driven honesty: hide the reasoning control unless the
         * descriptor exposes an adjustable scale. */
        .filter(
          (param) =>
            param.key !== 'reasoning_effort' || reasoning?.control === ReasoningControl.slider,
        )
        .map((param) => {
          if (
            param.key === 'reasoning_effort' &&
            reasoning?.allowedValues != null &&
            param.type === 'enum'
          ) {
            return { ...param, options: reasoning.allowedValues };
          }
          return param;
        })
    );
  }, [endpointType, endpointsConfig, model, provider, reasoning]);

  const reasoningHidden =
    reasoning != null &&
    reasoning.control === ReasoningControl.hidden &&
    (reasoning.reason ?? '') !== '';

  if (quickSettings.length === 0 && !reasoningHidden) {
    return null;
  }

  return (
    <>
      {quickSettings.map((setting) => {
        const Component = componentMapping[setting.component];
        if (!Component) {
          return null;
        }
        const { key, default: defaultValue, ...rest } = setting;
        return (
          <Component
            key={key}
            settingKey={key}
            defaultValue={defaultValue}
            {...rest}
            setOption={setOption}
            conversation={conversation}
          />
        );
      })}
      {reasoningHidden && (
        <div className="text-text-secondary text-xs" role="note">
          {reasoning.reason?.includes('not adjustable')
            ? localize('com_ui_reasoning_not_adjustable', { 0: model })
            : reasoning.reason}
        </div>
      )}
    </>
  );
}

function QuickSettings() {
  const localize = useLocalize();
  const { conversation } = useChatContext();
  const setOptionWithPersist = useAutonomyPersistence();
  const [open, setOpen] = useState(false);
  const { data: endpointsConfig = {} } = useGetEndpointsQuery();
  const provider = conversation?.endpoint ?? '';
  const model = conversation?.model ?? '';

  const endpointType = useMemo(
    () => getEndpointField(endpointsConfig, conversation?.endpoint, 'type'),
    [conversation?.endpoint, endpointsConfig],
  );

  const quickSettings = useMemo((): SettingDefinition[] => {
    const customParams = endpointsConfig[provider]?.customParams ?? {};
    const [combinedKey, endpointKey] = getSettingsKeys(endpointType ?? provider, model);
    const overriddenEndpointKey = customParams.defaultParamsEndpoint ?? endpointKey;
    const defaultParams = paramSettings[combinedKey] ?? paramSettings[overriddenEndpointKey] ?? [];
    const overriddenParamsMap = keyBy(customParams.paramDefinitions ?? [], 'key');
    const modelAwareParams = applyModelAwareDefaults(
      defaultParams.filter((param) => param != null && QUICK_SETTING_KEYS.has(param.key)),
      overriddenEndpointKey,
      model,
    );
    return modelAwareParams.map(
      (param) => (overriddenParamsMap[param.key] as SettingDefinition) ?? param,
    );
  }, [endpointType, endpointsConfig, model, provider]);

  if (quickSettings.length === 0) {
    return null;
  }

  return (
    <Ariakit.MenuProvider open={open} setOpen={setOpen}>
      <Ariakit.MenuButton
        aria-label={localize('com_ui_quick_settings')}
        className="border-border-light text-text-secondary hover:bg-surface-hover inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors"
      >
        <SlidersHorizontal className="icon-sm" aria-hidden="true" />
        {localize('com_ui_quick_settings')}
      </Ariakit.MenuButton>
      <Ariakit.Menu
        gutter={4}
        portal={true}
        unmountOnHide={true}
        className="animate-popover-top-left border-border-light bg-surface-secondary z-40 flex min-w-[280px] flex-col rounded-xl border p-3 shadow-lg"
      >
        <div className="text-text-secondary mb-2 text-xs font-medium">
          {localize('com_ui_generation_settings')}
        </div>
        <div className="flex flex-col gap-4">
          {quickSettings.map((setting) => {
            const Component = componentMapping[setting.component];
            if (!Component) {
              return null;
            }
            const { key, default: defaultValue, ...rest } = setting;
            return (
              <Component
                key={key}
                settingKey={key}
                defaultValue={defaultValue}
                {...rest}
                setOption={setOptionWithPersist}
                conversation={conversation}
              />
            );
          })}
        </div>
      </Ariakit.Menu>
    </Ariakit.MenuProvider>
  );
}

export default memo(QuickSettings);
