// This is the lambda to save an attribute to the current user. It gets called from the front end. It uses a 
// Cognito UserPool authorizer (configured through the API gateway), so when this is called, the user is authenticated
// and the user details are passed in. It writes or updates a DynamoDB document with this info.

// Note that this does NOT yet deploy... I just put the code in the lambda editor. I tried using SAM and Cloudformation for
// deploying, but put this on hold for now to focus on getting application functionality working. The inline editor, and
// manually configuring everything through AWS console works fine while my application is very small.

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, PutCommand } = require('@aws-sdk/lib-dynamodb');

const ddbClient = new DynamoDBClient({});
const ddb = DynamoDBDocumentClient.from(ddbClient);
const userAttributesTableName = process.env.USER_ATTRIBUTES_TABLE || 'UserAttributes';

exports.handler = async (event) => {
  try {
    if (!event.requestContext.authorizer) {
      return errorResponse('Authorization not configured');
    }
    
    const username = event.requestContext.authorizer.claims['cognito:username'];
    const userId = event.requestContext.authorizer.claims['sub'];
    const requestBody = JSON.parse(event.body);
    
    const data = await getUserAttributes(username);
    let userAttributes;
    if (!data || !data.Item || !data.Item.Username) {
      userAttributes = {
        Username: username,
        UserId: userId,
        CreatedAt: new Date().toISOString()
      };
    } else {
      userAttributes = data.Item; 
    }
    const allowedAttributes = ['AllowPublicAccess', 'LastLogin'];
    allowedAttributes.forEach((allowedAttribute) => {
      if (requestBody && requestBody[allowedAttribute] !== undefined) {
        userAttributes[allowedAttribute] = requestBody[allowedAttribute];
      }
    });
    await writeUserAttributes(userAttributes);
    console.log('Wrote user attributes');
    return successResponse();
  } catch (err) {
    console.error(err);
    return errorResponse('Error getting document');
  }
};

const successResponse = () => {
  return {
    statusCode: 200,
    body: JSON.stringify({}),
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

const getUserAttributes = (username) => {
  return ddb.send(new GetCommand({
    TableName: userAttributesTableName,
    Key: {
      Username: username
    },
    ConsistentRead: true
  }));
};

const writeUserAttributes = (userAttributes) => {
  userAttributes.UpdatedAt = new Date().toISOString();
  return ddb.send(new PutCommand({
    TableName: userAttributesTableName,
    Item: userAttributes
  }));
}
