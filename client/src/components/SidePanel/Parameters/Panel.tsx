import React, { useMemo, useState, useEffect, useCallback, useRef } from 'react';
import keyBy from 'lodash/keyBy';
import { ChevronDown, RotateCcw } from 'lucide-react';
import { Switch, Label } from '@librechat/client';
import {
  excludedKeys,
  paramSettings,
  getSettingsKeys,
  getEndpointField,
  SettingDefinition,
  tConvoUpdateSchema,
  applyModelAwareDefaults,
  advancedGenerationParamKeys,
} from 'librechat-data-provider';
import type { TPreset } from 'librechat-data-provider';
import { SaveAsPresetDialog } from '~/components/Endpoints';
import { QUICK_SETTING_KEYS } from '~/components/Chat/Input/QuickSettings';
import { useSetIndexOptions, useLocalize } from '~/hooks';
import { useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';
import { componentMapping } from './components';
import { useChatContext } from '~/Providers';
import { logger } from '~/utils';

export default function Parameters() {
  const localize = useLocalize();
  const { conversation, setConversation } = useChatContext();
  const { setOption } = useSetIndexOptions();

  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [preset, setPreset] = useState<TPreset | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const { data: endpointsConfig = {} } = useGetEndpointsQuery();
  const { data: startupConfig } = useGetStartupConfig();
  const webSearchConfigured = startupConfig?.webSearch != null;
  const provider = conversation?.endpoint ?? '';
  const model = conversation?.model ?? '';
  const advancedEnabled = conversation?.advancedParamsEnabled === true;

  const bedrockRegions = useMemo(() => {
    return endpointsConfig?.[conversation?.endpoint ?? '']?.availableRegions ?? [];
  }, [endpointsConfig, conversation?.endpoint]);

  const endpointType = useMemo(
    () => getEndpointField(endpointsConfig, conversation?.endpoint, 'type'),
    [conversation?.endpoint, endpointsConfig],
  );

  const parameters = useMemo((): SettingDefinition[] => {
    const customParams = endpointsConfig[provider]?.customParams ?? {};
    const [combinedKey, endpointKey] = getSettingsKeys(endpointType ?? provider, model);
    const overriddenEndpointKey = customParams.defaultParamsEndpoint ?? endpointKey;
    const defaultParams = paramSettings[combinedKey] ?? paramSettings[overriddenEndpointKey] ?? [];
    const overriddenParams = endpointsConfig[provider]?.customParams?.paramDefinitions ?? [];
    const overriddenParamsMap = keyBy(overriddenParams, 'key');
    const modelAwareParams = applyModelAwareDefaults(
      defaultParams.filter((param) => param != null),
      overriddenEndpointKey,
      model,
    );
    return modelAwareParams.map(
      (param) => (overriddenParamsMap[param.key] as SettingDefinition) ?? param,
    );
  }, [endpointType, endpointsConfig, model, provider]);

  const { standardParams, advancedParams } = useMemo(() => {
    const standard: SettingDefinition[] = [];
    const advanced: SettingDefinition[] = [];
    for (const param of parameters) {
      if (QUICK_SETTING_KEYS.has(param.key)) {
        continue;
      }
      if (advancedGenerationParamKeys.has(param.key)) {
        advanced.push(param);
        continue;
      }
      standard.push(param);
    }
    return { standardParams: standard, advancedParams: advanced };
  }, [parameters]);

  useEffect(() => {
    if (!parameters) {
      return;
    }

    const paramKeys = new Set(
      parameters.filter((setting) => setting != null).map((setting) => setting.key),
    );
    setConversation((prev) => {
      if (!prev) {
        return prev;
      }

      const updatedConversation = { ...prev };

      const conversationKeys = Object.keys(updatedConversation);
      const updatedKeys: string[] = [];
      conversationKeys.forEach((key) => {
        if (paramKeys.has(key)) {
          return;
        }

        if (excludedKeys.has(key)) {
          return;
        }

        if (prev[key] != null) {
          updatedKeys.push(key);
          delete updatedConversation[key];
        }
      });

      logger.log('parameters', 'parameters effect, updated keys:', updatedKeys);

      return updatedConversation;
    });
  }, [parameters, setConversation]);

  const previousModelRef = useRef(model);
  useEffect(() => {
    if (previousModelRef.current === model) {
      return;
    }
    previousModelRef.current = model;
    setConversation((prev) => {
      if (!prev || prev.advancedParamsModel === model) {
        return prev;
      }
      const updatedConversation = { ...prev, advancedParamsModel: model };
      advancedGenerationParamKeys.forEach((key) => {
        delete updatedConversation[key];
      });
      logger.log(
        'parameters',
        'model changed, cleared advanced overrides for:',
        prev.advancedParamsModel,
      );
      return updatedConversation;
    });
  }, [model, setConversation]);

  useEffect(() => {
    if (webSearchConfigured || conversation?.web_search == null) {
      return;
    }
    setConversation((prev) => {
      if (!prev || prev.web_search == null) {
        return prev;
      }
      const updatedConversation = { ...prev };
      delete updatedConversation.web_search;
      return updatedConversation;
    });
  }, [webSearchConfigured, conversation?.web_search, setConversation]);

  const toggleAdvanced = useCallback(
    (checked: boolean) => {
      setOption('advancedParamsEnabled')(checked);
      if (checked) {
        setOption('advancedParamsModel')(model);
      }
    },
    [setOption, model],
  );

  const resetAdvancedKey = useCallback(
    (key: string) => {
      setConversation((prev) => {
        if (!prev || prev[key] === undefined) {
          return prev;
        }
        const updatedConversation = { ...prev };
        delete updatedConversation[key];
        return updatedConversation;
      });
    },
    [setConversation],
  );

  const resetAdvancedParams = useCallback(() => {
    setConversation((prev) => {
      if (!prev) {
        return prev;
      }
      const updatedConversation = { ...prev };
      advancedGenerationParamKeys.forEach((key) => {
        delete updatedConversation[key];
      });
      return updatedConversation;
    });
  }, [setConversation]);

  const resetParameters = useCallback(() => {
    setConversation((prev) => {
      if (!prev) {
        return prev;
      }

      const updatedConversation = { ...prev };
      const resetKeys: string[] = [];

      Object.keys(updatedConversation).forEach((key) => {
        if (excludedKeys.has(key)) {
          return;
        }

        if (updatedConversation[key] !== undefined) {
          resetKeys.push(key);
          delete updatedConversation[key];
        }
      });

      logger.log('parameters', 'parameters reset, affected keys:', resetKeys);
      return updatedConversation;
    });
  }, [setConversation]);

  const openDialog = useCallback(() => {
    const newPreset = tConvoUpdateSchema.parse({
      ...conversation,
    }) as TPreset;
    setPreset(newPreset);
    setIsDialogOpen(true);
  }, [conversation]);

  if (!parameters) {
    return null;
  }

  const renderSetting = (setting: SettingDefinition) => {
    const Component = componentMapping[setting.component];
    if (!Component) {
      return null;
    }
    const { key, default: defaultValue, ...rest } = setting;

    if (key === 'region' && bedrockRegions.length) {
      rest.options = bedrockRegions;
    }

    const rendered = (
      <Component
        key={key}
        settingKey={key}
        defaultValue={defaultValue}
        {...rest}
        setOption={setOption}
        conversation={conversation}
      />
    );

    if (key === 'web_search' && !webSearchConfigured) {
      return (
        <div key={key} className="pointer-events-none opacity-50" aria-disabled="true">
          {rendered}
          <p className="mt-0.5 text-xs text-text-tertiary">
            {localize('com_ui_search_not_configured')}
          </p>
        </div>
      );
    }

    return rendered;
  };

  return (
    <div className="h-auto max-w-full px-3 pb-3 pt-2">
      <div className="grid grid-cols-2 gap-4">
        {standardParams.map((setting) => renderSetting(setting))}
      </div>
      {advancedParams.length > 0 && (
        <div className="mt-4 rounded-lg border border-border-medium">
          <button
            type="button"
            onClick={() => setAdvancedOpen((open) => !open)}
            className="flex w-full items-center justify-between px-3 py-2 text-sm font-medium text-text-primary hover:bg-surface-hover"
            aria-expanded={advancedOpen}
          >
            <span>{localize('com_ui_advanced_params')}</span>
            <ChevronDown
              className={`h-4 w-4 transition-transform ${advancedOpen ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </button>
          {advancedOpen && (
            <div className="border-t border-border-light px-3 pb-3 pt-2">
              <div className="mb-2 flex items-center justify-between">
                <Label className="text-sm text-text-primary">
                  {localize('com_ui_enable_advanced_params')}
                </Label>
                <Switch
                  checked={advancedEnabled}
                  onCheckedChange={toggleAdvanced}
                  aria-label={localize('com_ui_enable_advanced_params')}
                />
              </div>
              {!advancedEnabled && (
                <p className="mb-2 text-xs text-text-secondary">
                  {localize('com_ui_use_model_defaults')}
                </p>
              )}
              <div
                className={`grid grid-cols-2 gap-4 ${
                  advancedEnabled ? '' : 'pointer-events-none opacity-50'
                }`}
                aria-disabled={!advancedEnabled}
              >
                {advancedParams.map((setting) => {
                  const overridden = conversation?.[setting.key] !== undefined;
                  return (
                    <div
                      key={setting.key}
                      className="relative"
                      style={{
                        gridColumn: `span ${setting.columnSpan ?? 2} / span ${
                          setting.columnSpan ?? 2
                        }`,
                      }}
                    >
                      {renderSetting(setting)}
                      <span className="absolute right-0 top-0 flex items-center gap-1">
                        {overridden ? (
                          advancedEnabled && (
                            <button
                              type="button"
                              onClick={() => resetAdvancedKey(setting.key)}
                              className="rounded p-0.5 text-text-tertiary hover:bg-surface-hover hover:text-text-primary"
                              title={localize('com_ui_reset_to_default')}
                              aria-label={localize('com_ui_reset_to_default')}
                            >
                              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          )
                        ) : (
                          <span className="text-xs text-text-tertiary">
                            {localize('com_ui_default_tag')}
                          </span>
                        )}
                      </span>
                    </div>
                  );
                })}
              </div>
              {advancedEnabled && (
                <button
                  type="button"
                  onClick={resetAdvancedParams}
                  className="btn btn-neutral mt-3 flex w-full items-center justify-center gap-2 px-4 py-1.5 text-sm"
                >
                  <RotateCcw className="h-4 w-4" aria-hidden="true" />
                  {localize('com_ui_reset_all_defaults')}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <div className="mt-4 flex justify-center">
        <button
          type="button"
          onClick={resetParameters}
          className="btn btn-neutral flex w-full items-center justify-center gap-2 px-4 py-2 text-sm"
        >
          <RotateCcw className="h-4 w-4" aria-hidden="true" />
          {localize('com_ui_reset_var', { 0: localize('com_ui_model_parameters') })}
        </button>
      </div>
      <div className="mt-2 flex justify-center">
        <button
          onClick={openDialog}
          className="btn btn-primary focus:shadow-outline flex w-full items-center justify-center px-4 py-2 font-semibold text-white hover:bg-green-600 focus:border-green-500"
          type="button"
        >
          {localize('com_endpoint_save_as_preset')}
        </button>
      </div>
      {preset && (
        <SaveAsPresetDialog open={isDialogOpen} onOpenChange={setIsDialogOpen} preset={preset} />
      )}
    </div>
  );
}
