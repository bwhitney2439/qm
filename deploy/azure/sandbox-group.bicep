param name string
param location string
param identityId string
param identityPrincipalId string
param deployerObjectId string = ''
param subnetId string = ''

var sandboxGroupDataOwner = 'c24cf47c-5077-412d-a19c-45202126392c'

resource sandboxGroup 'Microsoft.App/sandboxGroups@2026-07-01' = {
  name: name
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${identityId}': {} }
  }
  properties: {}
}

resource coreAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(sandboxGroup.id, identityId, sandboxGroupDataOwner)
  scope: sandboxGroup
  properties: {
    principalId: identityPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', sandboxGroupDataOwner)
  }
}

resource deployerAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(deployerObjectId)) {
  name: guid(sandboxGroup.id, deployerObjectId, sandboxGroupDataOwner)
  scope: sandboxGroup
  properties: {
    principalId: deployerObjectId
    principalType: 'User'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', sandboxGroupDataOwner)
  }
}

resource vnetConnection 'Microsoft.App/sandboxGroups/vnetConnections@2026-07-01' = if (!empty(subnetId)) {
  parent: sandboxGroup
  name: 'private'
  location: location
  properties: { subnetId: subnetId }
}

output name string = sandboxGroup.name
output vnetConnectionName string = empty(subnetId) ? '' : vnetConnection.name
