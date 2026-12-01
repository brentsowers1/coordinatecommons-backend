const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand } = require('@aws-sdk/lib-dynamodb');

const ddbClient = new DynamoDBClient({});
const ddb = DynamoDBDocumentClient.from(ddbClient);
const userAttributesTableName = process.env.USER_ATTRIBUTES_TABLE || 'UserAttributes';

exports.handler = async (event) => {
  try {
    const rCtx = event.requestContext;
    const username = (rCtx && rCtx.authorizer && rCtx.authorizer.claims && rCtx.authorizer.claims['cognito:username']) ?
      rCtx.authorizer.claims['cognito:username'] :
      (event.queryStringParameters && event.queryStringParameters.username);

    if (!username) {
      return errorResponse('No username provided');
    }
    const data = await getUserAttributes(username);
    if (data && data.Item && data.Item.Username) {
      console.log('Got user attributes');
      let responseItem = data.Item;
      if (event.queryStringParameters && event.queryStringParameters.username) {
        // We don't want to return all preferences if this is a public, unauthenticated request. Only return
        // the attributes needed for public requests.
        responseItem = {
          Username: data.Item.Username,
          UserId: data.Item.UserId,
          AllowPublicAccess: data.Item.AllowPublicAccess
        };
      }
      return successResponse(responseItem);
    } else {
      console.warn('No user attributes found for' + username);
      return errorResponse('No user attributes found');
    }
  } catch (err) {
    console.error(err);
    return errorResponse('Error getting user attributes');
  }
};

const getUserAttributes = (username) => {
  const key = {
    Username: username
  };
  return ddb.send(new GetCommand({
    TableName: userAttributesTableName,
    Key: key,
    ConsistentRead: true
  }));
};

const successResponse = (userAttributes) => {
  return {
    statusCode: 200,
    body: JSON.stringify(userAttributes),
    headers: {
      'Access-Control-Allow-Origin': '*',
    }
  };
};

const errorResponse = (errorMessage) => {
  return {
    statusCode: 500,
    body: JSON.stringify({
      Error: errorMessage,
    }),
    headers: {
      'Access-Control-Allow-Origin': '*',
    },
  };
};
