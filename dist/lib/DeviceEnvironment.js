import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.js";
import { SshDeviceHostConfigs, EasDeviceHostConfigs, SimlockDeviceHostConfigs } from "./schemas.js";
import { SecretProviderId, SecretProviderSlug } from "./secretValue.js";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
                                             
                                           
                                             

const SecretProviderKind = SecretProviderSlug.pipe(Schema.brand("SecretProviderKind"));

/** Kinds decode their own config; unknown-kind envelopes round-trip verbatim across versions. */
const SecretProviderConfig = Schema.Struct({
  kind: SecretProviderKind,
  label: TrimmedNonEmptyString,
  config: Schema.optionalKey(Schema.Unknown),
});

                                                              
const DeviceSettingsSchema = Schema.Struct({
  enableDeviceSupport: Schema.Boolean,
  enableAgentDeviceAccess: Schema.Boolean,
  deviceOnboardingCompleted: Schema.Boolean,
  deviceHosts: SshDeviceHostConfigs,
  easDeviceHosts: EasDeviceHostConfigs,
  simlockDeviceHosts: SimlockDeviceHostConfigs,
  simlockDeviceHostsEnabled: Schema.Boolean,
});
export const DEFAULT_DEVICE_SETTINGS                 = {
  enableDeviceSupport: false,
  enableAgentDeviceAccess: false,
  deviceOnboardingCompleted: false,
  deviceHosts: [],
  easDeviceHosts: [],
  simlockDeviceHosts: [],
  simlockDeviceHostsEnabled: false,
};
                                                                            

export const DeviceConfiguration = Schema.Struct({
  ...DeviceSettingsSchema.fields,
  deviceHosts: Schema.toType(SshDeviceHostConfigs),
  easDeviceHosts: Schema.toType(EasDeviceHostConfigs),
  simlockDeviceHosts: Schema.toType(SimlockDeviceHostConfigs),
  secretProviders: Schema.toType(Schema.Record(SecretProviderId, SecretProviderConfig)),
  projectSettingsOverrides: Schema.Record(
    ProjectId,
    Schema.Struct({
      enableAgentDeviceAccess: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
                                                                  

export const deviceConfigurationFromSettings = (
  settings                  
                                                                             ,
)                      => ({
  enableDeviceSupport: settings.enableDeviceSupport,
  enableAgentDeviceAccess: settings.enableAgentDeviceAccess,
  deviceOnboardingCompleted: settings.deviceOnboardingCompleted,
  deviceHosts: settings.deviceHosts,
  easDeviceHosts: settings.easDeviceHosts,
  simlockDeviceHosts: settings.simlockDeviceHosts,
  simlockDeviceHostsEnabled: settings.simlockDeviceHostsEnabled,
  secretProviders: settings.secretProviders,
  projectSettingsOverrides: Object.fromEntries(
    Object.entries(settings.projectSettingsOverrides).map(([id, override]) => [
      id,
      override.enableAgentDeviceAccess === undefined
        ? {}
        : { enableAgentDeviceAccess: override.enableAgentDeviceAccess },
    ]),
  ),
});

export class DeviceEnvironment extends Context.Service 
                    
   
                             
                              
                                       
                                                                             
                                                                                                
                              
                     
             
                         
                                                                                         
         
        
                                                     
   
 ()("@dotfiles/device/DeviceEnvironment") {}
