import React, { memo, useMemo, useState } from 'react';
import keyBy from 'lodash/keyBy';
import * as Ariakit from '@ariakit/react';
import { SlidersHorizontal } from 'lucide-react';
import {
  paramSettings,
  getSettingsKeys,
  getEndpointField,
  applyModelAwareDefaults,
} from 'librechat-data-provider';
import type { SettingDefinition } from 'librechat-data-provider';
import { componentMapping } from '~/components/SidePanel/Parameters/components';
import { useSetIndexOptions, useLocalize } from '~/hooks';
import { useGetEndpointsQuery } from '~/data-provider';
import { useChatContext } from '~/Providers';

export const QUICK_SETTING_KEYS = new Set([
  'autonomyLevel',
  'reasoning_effort',
  'maxContextTokens',
]);

function QuickSettings() {
  const localize = useLocalize();
  const { conversation } = useChatContext();
  const { setOption } = useSetIndexOptions();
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
        className="inline-flex items-center gap-1.5 rounded-full border border-border-light px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:bg-surface-hover"
      >
        <SlidersHorizontal className="icon-sm" aria-hidden="true" />
        {localize('com_ui_quick_settings')}
      </Ariakit.MenuButton>
      <Ariakit.Menu
        gutter={4}
        portal={true}
        unmountOnHide={true}
        className="animate-popover-top-left z-40 flex min-w-[280px] flex-col rounded-xl border border-border-light bg-surface-secondary p-3 shadow-lg"
      >
        <div className="mb-2 text-xs font-medium text-text-secondary">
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
                setOption={setOption}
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
