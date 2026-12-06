param prefix string
param location string
param addressSpace string = '10.40.0.0/16'
param extraZones array = []

var delegatedToApps = [
  {
    name: 'apps'
    properties: { serviceName: 'Microsoft.App/environments' }
  }
]
var zones = concat(
  [
    'privatelink.vaultcore.azure.net'
    'privatelink.blob.${environment().suffixes.storage}'
    'privatelink.azurecr.io'
    'privatelink.postgres.database.azure.com'
  ],
  extraZones
)

resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: '${prefix}-vnet'
  location: location
  properties: {
    addressSpace: { addressPrefixes: [addressSpace] }
    subnets: [
      {
        name: 'apps'
        properties: { addressPrefix: cidrSubnet(addressSpace, 23, 0), delegations: delegatedToApps }
      }
      {
        name: 'internal'
        properties: { addressPrefix: cidrSubnet(addressSpace, 23, 1), delegations: delegatedToApps }
      }
      {
        name: 'sandboxes'
        properties: { addressPrefix: cidrSubnet(addressSpace, 23, 2), delegations: delegatedToApps }
      }
      {
        name: 'endpoints'
        properties: { addressPrefix: cidrSubnet(addressSpace, 24, 6) }
      }
    ]
  }
}

resource dnsZones 'Microsoft.Network/privateDnsZones@2024-06-01' = [for zone in zones: {
  name: zone
  location: 'global'
}]

resource dnsLinks 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = [for (zone, i) in zones: {
  parent: dnsZones[i]
  name: '${prefix}-vnet'
  location: 'global'
  properties: {
    virtualNetwork: { id: vnet.id }
    registrationEnabled: false
  }
}]

output vnetId string = vnet.id
output appsSubnetId string = vnet.properties.subnets[0].id
output internalSubnetId string = vnet.properties.subnets[1].id
output sandboxesSubnetId string = vnet.properties.subnets[2].id
output endpointsSubnetId string = vnet.properties.subnets[3].id
