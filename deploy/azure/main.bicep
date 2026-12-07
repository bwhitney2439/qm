targetScope = 'resourceGroup'

param location string = resourceGroup().location
param prefix string = 'qm'
param coreImage string
param publicWebUrl string
param orgId string
param entraTenantId string
param entraClientId string
param allowedEmailDomain string
param postgresAdminLogin string = 'qmadmin'
@secure()
param postgresAdminPassword string
param postgresVersion string = '17'
@allowed(['azure', 'sprites'])
param sandboxBackend string = 'azure'
param azureSandboxImage string = 'public:ubuntu'
param deployApps bool = true
param deployerObjectId string = ''
param registryName string = take('${prefix}acr${uniqueString(resourceGroup().id)}', 50)
param s3proxyImage string = 'docker.io/andrewgaul/s3proxy:latest'
param privateNetwork bool = true
param deployerIp string = ''
param egressProxyImage string = ''
param modelBaseUrl string = ''
param foundryAccountId string = ''
param adminEmail string = ''
param slack bool = false
param azureDevOpsOrg string = ''

var suffix = uniqueString(resourceGroup().id)
var bucket = 'qm-data'
var entraAuthority = '${az.environment().authentication.loginEndpoint}${entraTenantId}'
var keyVaultSecretsUser = '4633458b-17de-408a-b874-0445c86b69e6'
var keyVaultSecretsOfficer = 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7'
var acrPull = '7f951dda-4ed3-4680-a7ca-43fe172d538d'
var useAzureSandbox = sandboxBackend == 'azure'
var useEgressProxy = privateNetwork && !empty(egressProxyImage)
var foundryZones = [
  'privatelink.cognitiveservices.azure.com'
  'privatelink.openai.azure.com'
  'privatelink.services.ai.azure.com'
]
var usePrivateFoundry = privateNetwork && !empty(foundryAccountId)
var deployerIpRules = empty(deployerIp) ? [] : [deployerIp]
var egressSecretNames = ['database-url', 'capability-secret']
var sharedSecretNames = [
  'database-url'
  'core-signing-secret'
  'deployment-control-secret'
  'capability-secret'
  'portal-session-secret'
  'portal-identity-secret'
  'connector-secret-key'
  'skill-signing-secret'
  'oidc-client-secret'
  'anthropic-api-key'
  's3-access-key-id'
  's3-secret-access-key'
]
var integrationSecretNames = concat(
  slack ? ['slack-bot-token', 'slack-app-token'] : [],
  empty(azureDevOpsOrg) ? [] : ['azure-devops-auth']
)
var coreSecretNames = concat(sharedSecretNames, integrationSecretNames, useAzureSandbox ? [] : ['sprites-token'])
var azureDevOpsCredential = {
  slug: 'azure-devops'
  displayName: 'Azure DevOps'
  host: 'dev.azure.com'
  secretEnv: 'AZURE_DEVOPS_AUTH'
  injection: { header: 'Authorization', scheme: 'Basic' }
  allowedMethods: ['GET', 'POST', 'PATCH']
  allowedPathPrefixes: ['/${azureDevOpsOrg}/']
}
var backendEnv = useAzureSandbox
  ? [
      { name: 'AZURE_CLIENT_ID', value: identity.properties.clientId }
      { name: 'AZURE_SANDBOX_SUBSCRIPTION_ID', value: subscription().subscriptionId }
      { name: 'AZURE_SANDBOX_RESOURCE_GROUP', value: resourceGroup().name }
      { name: 'AZURE_SANDBOX_GROUP', value: '${prefix}-sandboxes' }
      { name: 'AZURE_SANDBOX_REGION', value: location }
      { name: 'AZURE_SANDBOX_IMAGE', value: azureSandboxImage }
      { name: 'AZURE_SANDBOX_SNAPSHOT_S3_BUCKET', value: bucket }
      ...(privateNetwork ? [{ name: 'AZURE_SANDBOX_VNET_CONNECTION', value: sandboxGroup!.outputs.vnetConnectionName }] : [])
    ]
  : [
      { name: 'SPRITES_SNAPSHOT_S3_BUCKET', value: bucket }
      { name: 'SPRITES_TOKEN', secretRef: 'sprites-token' }
    ]

var optionalEnv = concat(
  useEgressProxy ? [{ name: 'EGRESS_PROXY_URL', value: 'http://${prefix}-egress.${internalEnvironment!.properties.defaultDomain}:48080' }] : [],
  empty(modelBaseUrl) ? [] : [{ name: 'ANTHROPIC_BASE_URL', value: modelBaseUrl }],
  empty(adminEmail) ? [] : [{ name: 'ADMIN_GRANTS', value: '${adminEmail}:org_admin' }],
  slack
    ? [
        { name: 'SLACK_BOT_TOKEN', secretRef: 'slack-bot-token' }
        { name: 'SLACK_APP_TOKEN', secretRef: 'slack-app-token' }
      ]
    : [],
  empty(azureDevOpsOrg)
    ? []
    : [
        { name: 'AZURE_DEVOPS_AUTH', secretRef: 'azure-devops-auth' }
        { name: 'BROKER_CREDENTIALS', value: string([azureDevOpsCredential]) }
      ]
)

module network 'network.bicep' = if (privateNetwork) {
  name: 'network'
  params: {
    prefix: prefix
    location: location
    extraZones: usePrivateFoundry ? foundryZones : []
  }
}

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${prefix}-logs-${suffix}'
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
  }
}

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${prefix}-core-${suffix}'
  location: location
}

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: take('${prefix}kv${suffix}', 24)
  location: location
  properties: {
    tenantId: subscription().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
    networkAcls: privateNetwork
      ? {
          defaultAction: 'Deny'
          bypass: 'AzureServices'
          ipRules: map(deployerIpRules, ip => { value: ip })
        }
      : null
  }
}

resource vaultReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(vault.id, identity.id, keyVaultSecretsUser)
  scope: vault
  properties: {
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', keyVaultSecretsUser)
  }
}

resource egressIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = if (useEgressProxy) {
  name: '${prefix}-egress-${suffix}'
  location: location
}

resource egressSecrets 'Microsoft.KeyVault/vaults/secrets@2023-07-01' existing = [for name in egressSecretNames: {
  parent: vault
  name: name
}]

resource egressSecretReaders 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for (name, i) in egressSecretNames: if (deployApps && useEgressProxy) {
  name: guid(vault.id, name, '${prefix}-egress', keyVaultSecretsUser)
  scope: egressSecrets[i]
  properties: {
    principalId: egressIdentity!.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', keyVaultSecretsUser)
  }
}]

resource egressRegistryPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (useEgressProxy) {
  name: guid(registry.id, '${prefix}-egress', acrPull)
  scope: registry
  properties: {
    principalId: egressIdentity!.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', acrPull)
  }
}

resource vaultWriter 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(deployerObjectId)) {
  name: guid(vault.id, deployerObjectId, keyVaultSecretsOfficer)
  scope: vault
  properties: {
    principalId: deployerObjectId
    principalType: 'User'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', keyVaultSecretsOfficer)
  }
}

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: registryName
  location: location
  sku: { name: privateNetwork ? 'Premium' : 'Basic' }
  properties: {
    adminUserEnabled: false
    networkRuleBypassOptions: 'AzureServices'
    networkRuleSet: privateNetwork
      ? {
          defaultAction: 'Deny'
          ipRules: map(deployerIpRules, ip => { action: 'Allow', value: ip })
        }
      : null
  }
}

resource registryPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(registry.id, identity.id, acrPull)
  scope: registry
  properties: {
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', acrPull)
  }
}

module sandboxGroup 'sandbox-group.bicep' = if (useAzureSandbox) {
  name: 'sandbox-group'
  params: {
    name: '${prefix}-sandboxes'
    location: location
    identityId: identity.id
    identityPrincipalId: identity.properties.principalId
    deployerObjectId: deployerObjectId
    subnetId: privateNetwork ? network!.outputs.sandboxesSubnetId : ''
  }
}

resource postgres 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' = {
  name: '${prefix}-pg-${suffix}'
  location: location
  sku: { name: 'Standard_B2s', tier: 'Burstable' }
  properties: {
    version: postgresVersion
    administratorLogin: postgresAdminLogin
    administratorLoginPassword: postgresAdminPassword
    storage: { storageSizeGB: 32, autoGrow: 'Enabled' }
    backup: { backupRetentionDays: 7, geoRedundantBackup: 'Disabled' }
    highAvailability: { mode: 'Disabled' }
    network: { publicNetworkAccess: privateNetwork ? 'Disabled' : 'Enabled' }
  }
}

resource postgresExtensions 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2024-08-01' = {
  parent: postgres
  name: 'azure.extensions'
  properties: {
    value: 'VECTOR,PG_TRGM,BTREE_GIN'
    source: 'user-override'
  }
}

resource postgresAzureAccess 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2024-08-01' = if (!privateNetwork) {
  parent: postgres
  name: 'allow-azure-services'
  dependsOn: [postgresExtensions]
  properties: { startIpAddress: '0.0.0.0', endIpAddress: '0.0.0.0' }
}

resource database 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2024-08-01' = {
  parent: postgres
  name: 'qm'
  dependsOn: [postgresExtensions, postgresAzureAccess]
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: take('${prefix}st${suffix}', 24)
  location: location
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    supportsHttpsTrafficOnly: true
    publicNetworkAccess: privateNetwork ? 'Disabled' : 'Enabled'
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
}

resource container 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: bucket
}

resource environment 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: '${prefix}-env-${suffix}'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logs.properties.customerId
        sharedKey: logs.listKeys().primarySharedKey
      }
    }
    workloadProfiles: privateNetwork ? [{ name: 'Consumption', workloadProfileType: 'Consumption' }] : null
    vnetConfiguration: privateNetwork ? { infrastructureSubnetId: network!.outputs.appsSubnetId, internal: false } : null
  }
}

resource internalEnvironment 'Microsoft.App/managedEnvironments@2024-03-01' = if (useEgressProxy) {
  name: '${prefix}-internal-${suffix}'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logs.properties.customerId
        sharedKey: logs.listKeys().primarySharedKey
      }
    }
    workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }]
    vnetConfiguration: { infrastructureSubnetId: network!.outputs.internalSubnetId, internal: true }
  }
}

module internalDns 'internal-dns.bicep' = if (useEgressProxy) {
  name: 'internal-dns'
  params: {
    domain: internalEnvironment!.properties.defaultDomain
    staticIp: internalEnvironment!.properties.staticIp
    vnetId: network!.outputs.vnetId
  }
}

var privateEndpoints = concat(
  [
    { name: 'vault', targetId: vault.id, groupId: 'vault', zones: ['privatelink.vaultcore.azure.net'] }
    { name: 'blob', targetId: storage.id, groupId: 'blob', zones: ['privatelink.blob.${az.environment().suffixes.storage}'] }
    { name: 'registry', targetId: registry.id, groupId: 'registry', zones: ['privatelink.azurecr.io'] }
    { name: 'postgres', targetId: postgres.id, groupId: 'postgresqlServer', zones: ['privatelink.postgres.database.azure.com'] }
  ],
  usePrivateFoundry ? [{ name: 'foundry', targetId: foundryAccountId, groupId: 'account', zones: foundryZones }] : []
)

module endpoints 'private-endpoint.bicep' = [for pe in (privateNetwork ? privateEndpoints : []): {
  name: 'pe-${pe.name}'
  params: {
    name: '${prefix}-pe-${pe.name}'
    location: location
    subnetId: network!.outputs.endpointsSubnetId
    targetId: pe.targetId
    groupId: pe.groupId
    zoneIds: map(pe.zones, zone => resourceId('Microsoft.Network/privateDnsZones', zone))
  }
}]

resource egressProxy 'Microsoft.App/containerApps@2024-03-01' = if (deployApps && useEgressProxy) {
  name: '${prefix}-egress'
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${egressIdentity.id}': {} }
  }
  dependsOn: [egressSecretReaders, egressRegistryPull, endpoints, internalDns]
  properties: {
    managedEnvironmentId: internalEnvironment.id
    configuration: {
      ingress: { external: true, transport: 'tcp', targetPort: 48080, exposedPort: 48080 }
      registries: [{ server: registry.properties.loginServer, identity: egressIdentity.id }]
      secrets: [for name in egressSecretNames: {
        name: name
        keyVaultUrl: '${vault.properties.vaultUri}secrets/${name}'
        identity: egressIdentity.id
      }]
    }
    template: {
      containers: [
        {
          name: 'egress'
          image: egressProxyImage
          resources: { cpu: json('0.5'), memory: '1Gi' }
          env: [
            { name: 'NODE_ENV', value: 'production' }
            { name: 'ORG_ID', value: orgId }
            { name: 'DATABASE_URL', secretRef: 'database-url' }
            { name: 'CAPABILITY_SECRET', secretRef: 'capability-secret' }
          ]
        }
      ]
      scale: { minReplicas: 1, maxReplicas: 1 }
    }
  }
}

resource s3proxy 'Microsoft.App/containerApps@2024-03-01' = if (deployApps) {
  name: '${prefix}-s3'
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${identity.id}': {} }
  }
  dependsOn: [vaultReader, endpoints]
  properties: {
    managedEnvironmentId: environment.id
    configuration: {
      ingress: { external: true, targetPort: 80, transport: 'http' }
      secrets: [
        { name: 'storage-key', value: storage.listKeys().keys[0].value }
        { name: 's3-access-key-id', keyVaultUrl: '${vault.properties.vaultUri}secrets/s3-access-key-id', identity: identity.id }
        { name: 's3-secret-access-key', keyVaultUrl: '${vault.properties.vaultUri}secrets/s3-secret-access-key', identity: identity.id }
      ]
    }
    template: {
      containers: [
        {
          name: 's3proxy'
          image: s3proxyImage
          resources: { cpu: json('0.5'), memory: '1Gi' }
          env: [
            { name: 'S3PROXY_ENDPOINT', value: 'http://0.0.0.0:80' }
            { name: 'S3PROXY_AUTHORIZATION', value: 'aws-v2-or-v4' }
            { name: 'S3PROXY_IDENTITY', secretRef: 's3-access-key-id' }
            { name: 'S3PROXY_CREDENTIAL', secretRef: 's3-secret-access-key' }
            { name: 'S3PROXY_CORS_ALLOW_ORIGINS', value: publicWebUrl }
            { name: 'S3PROXY_CORS_ALLOW_METHODS', value: 'GET PUT POST HEAD' }
            { name: 'S3PROXY_CORS_ALLOW_HEADERS', value: '*' }
            { name: 'S3PROXY_CORS_EXPOSED_HEADERS', value: 'ETag' }
            { name: 'JCLOUDS_PROVIDER', value: 'azureblob' }
            { name: 'JCLOUDS_ENDPOINT', value: storage.properties.primaryEndpoints.blob }
            { name: 'JCLOUDS_IDENTITY', value: storage.name }
            { name: 'JCLOUDS_CREDENTIAL', secretRef: 'storage-key' }
          ]
        }
      ]
      scale: { minReplicas: 1, maxReplicas: 1 }
    }
  }
}

resource core 'Microsoft.App/containerApps@2024-03-01' = if (deployApps) {
  name: '${prefix}-core'
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${identity.id}': {} }
  }
  dependsOn: [vaultReader, registryPull, postgresExtensions, database, container, endpoints, egressProxy]
  properties: {
    managedEnvironmentId: environment.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 8000
        transport: 'auto'
        allowInsecure: false
      }
      registries: [{ server: registry.properties.loginServer, identity: identity.id }]
      secrets: [for name in coreSecretNames: {
        name: name
        keyVaultUrl: '${vault.properties.vaultUri}secrets/${name}'
        identity: identity.id
      }]
    }
    template: {
      containers: [
        {
          name: 'core'
          image: coreImage
          resources: { cpu: json('2'), memory: '4Gi' }
          env: concat(backendEnv, optionalEnv, [
            { name: 'PORT', value: '8080' }
            { name: 'PUBLIC_PORT', value: '8000' }
            { name: 'NODE_ENV', value: 'production' }
            { name: 'DATA_DIR', value: '/data' }
            { name: 'ORG_ID', value: orgId }
            { name: 'PUBLIC_WEB_URL', value: publicWebUrl }
            { name: 'PUBLIC_API_URL', value: publicWebUrl }
            { name: 'REQUIRE_SIGNED_PORTAL_IDENTITY', value: '1' }
            { name: 'SANDBOX_BACKEND', value: sandboxBackend }
            { name: 'MODEL_PROVIDER', value: 'anthropic' }
            { name: 'SECURITY_SCREEN', value: 'off' }
            { name: 'SNAPSHOT_STORE', value: 's3' }
            { name: 'TRANSFER_STORE', value: 's3' }
            { name: 'S3_BUCKET', value: bucket }
            { name: 'S3_REGION', value: 'us-east-1' }
            { name: 'AWS_REGION', value: 'us-east-1' }
            { name: 'AWS_ENDPOINT_URL_S3', value: 'https://${s3proxy.properties.configuration.ingress.fqdn}' }
            { name: 'OIDC_ISSUER', value: '${entraAuthority}/v2.0' }
            { name: 'OIDC_AUTH_ENDPOINT', value: '${entraAuthority}/oauth2/v2.0/authorize' }
            { name: 'OIDC_TOKEN_ENDPOINT', value: '${entraAuthority}/oauth2/v2.0/token' }
            { name: 'OIDC_USERINFO_ENDPOINT', value: 'https://graph.microsoft.com/oidc/userinfo' }
            { name: 'OIDC_JWKS_URI', value: '${entraAuthority}/discovery/v2.0/keys' }
            { name: 'OIDC_CLIENT_ID', value: entraClientId }
            { name: 'OIDC_SCOPES', value: 'openid profile email' }
            { name: 'OIDC_PRINCIPAL_CLAIM', value: 'email' }
            { name: 'OIDC_ALLOWED_EMAIL_DOMAIN', value: allowedEmailDomain }
            { name: 'DATABASE_URL', secretRef: 'database-url' }
            { name: 'CORE_SIGNING_SECRET', secretRef: 'core-signing-secret' }
            { name: 'DEPLOYMENT_CONTROL_SECRET', secretRef: 'deployment-control-secret' }
            { name: 'CAPABILITY_SECRET', secretRef: 'capability-secret' }
            { name: 'PORTAL_SESSION_SECRET', secretRef: 'portal-session-secret' }
            { name: 'PORTAL_IDENTITY_SECRET', secretRef: 'portal-identity-secret' }
            { name: 'CONNECTOR_SECRET_KEY', secretRef: 'connector-secret-key' }
            { name: 'SKILL_SIGNING_SECRET', secretRef: 'skill-signing-secret' }
            { name: 'OIDC_CLIENT_SECRET', secretRef: 'oidc-client-secret' }
            { name: 'ANTHROPIC_API_KEY', secretRef: 'anthropic-api-key' }
            { name: 'AWS_ACCESS_KEY_ID', secretRef: 's3-access-key-id' }
            { name: 'AWS_SECRET_ACCESS_KEY', secretRef: 's3-secret-access-key' }
          ])
          probes: [
            {
              type: 'Liveness'
              httpGet: { path: '/healthz', port: 8080 }
              periodSeconds: 15
              timeoutSeconds: 2
            }
            {
              type: 'Readiness'
              httpGet: { path: '/healthz', port: 8000 }
              periodSeconds: 15
              timeoutSeconds: 2
            }
            {
              type: 'Startup'
              httpGet: { path: '/healthz', port: 8080 }
              periodSeconds: 5
              failureThreshold: 60
            }
          ]
          volumeMounts: [{ volumeName: 'data', mountPath: '/data' }]
        }
      ]
      volumes: [{ name: 'data', storageType: 'EmptyDir' }]
      scale: { minReplicas: 1, maxReplicas: 1 }
    }
  }
}

output coreUrl string = 'https://${prefix}-core.${environment.properties.defaultDomain}'
output oidcRedirectHint string = '${publicWebUrl}/auth/callback'
output s3Endpoint string = deployApps ? 'https://${s3proxy.properties.configuration.ingress.fqdn}' : ''
output postgresHost string = postgres.properties.fullyQualifiedDomainName
output keyVaultName string = vault.name
output storageAccountName string = storage.name
output registryLoginServer string = registry.properties.loginServer
output identityResourceId string = identity.id
output sandboxGroupName string = useAzureSandbox ? '${prefix}-sandboxes' : ''
