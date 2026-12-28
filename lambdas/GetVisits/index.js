const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');

const ddbClient = new DynamoDBClient({});
const ddb = DynamoDBDocumentClient.from(ddbClient);
const placesVisitedTableName = process.env.PLACES_VISITED_TABLE || 'PlacesVisited';

exports.handler = async (event) => {
  try {
    const rCtx = event.requestContext;
    const usernameFromClaims = rCtx && rCtx.authorizer && rCtx.authorizer.claims && rCtx.authorizer.claims['sub'];
    const userId = usernameFromClaims || (event.queryStringParameters && event.queryStringParameters.sub);
    if (!userId) {
      return errorResponse('No sub provided');
    }
    const placeType = event.queryStringParameters ? event.queryStringParameters.placeType : null;
    if (placeType) {
      const data = await getPlacesVisitedByType(userId, placeType);
      if (data && data.Item && data.Item.UserId) {
        return successResponse({
          placesVisited: data.Item.PlacesVisited
        });
      } else {
        console.log('No document found');
        return successResponse({placesVisited: []});
      }
    } else {
      const data = await getAllPlacesVisited(userId);
      if (data && data.Items) {
        return successResponse({places: data.Items});
      } else {
        return successResponse({places: []});
      }
    }
  } catch (err) {
    console.error(err);
    return errorResponse('Error getting visits');
  }
};

const getPlacesVisitedByType = (userId, placeType) => {
  const key = {
    UserId: userId,
    PlaceType: placeType
  };
  return ddb.send(new GetCommand({
    TableName: placesVisitedTableName,
    Key: key,
    ConsistentRead: true
  }));
};

const getAllPlacesVisited = (userId) => {
  return ddb.send(new QueryCommand({
    TableName: placesVisitedTableName,
    KeyConditionExpression: 'UserId = :userId',
    ExpressionAttributeValues: {
      ':userId': userId
    },
    ProjectionExpression: 'PlacesVisited, PlaceType',
    ConsistentRead: true
  }));
};


const successResponse = (responseBody) => {
  return {
    statusCode: 200,
    body: JSON.stringify(responseBody),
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
