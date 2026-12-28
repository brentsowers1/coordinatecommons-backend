// This is the lambda to save a place that you've visited, or unvisited. It gets called from the front end. It uses a 
// Cognito UserPool authorizer (configured through the API gateway), so when this is called, the user is authenticated
// and the user details are passed in. It writes or updates a DynamoDB document for the user with all of their 
// places visited.

// Note that this does NOT yet deploy... I just put the code in the lambda editor. I tried using SAM and Cloudformation for
// deploying, but put this on hold for now to focus on getting application functionality working. The inline editor, and
// manually configuring everything through AWS console works fine while my application is very small.

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, PutCommand } = require('@aws-sdk/lib-dynamodb');

const ddbClient = new DynamoDBClient({});
const ddb = DynamoDBDocumentClient.from(ddbClient);
const placesVisitedTableName = process.env.PLACES_VISITED_TABLE || 'PlacesVisited';

exports.handler = async (event) => {
  try {
    if (!event.requestContext.authorizer) {
      return errorResponse('Authorization not configured');
    }
    
    const username = event.requestContext.authorizer.claims['cognito:username'];
    const userId = event.requestContext.authorizer.claims['sub'];
    const requestBody = JSON.parse(event.body);
    if (!requestBody.placeId) {
      return errorResponse('No place ID specified in request');
    }
    if (!requestBody.placeType) {
      return errorResponse('No place type specified in request');
    }
    
    const data = await getPlacesVisited(userId, requestBody.placeType);
    const visited = requestBody.visited === true;
    const placeId = requestBody.placeId;
    if (!data || !data.Item || !data.Item.UserId) {
      if (!visited) {
        console.log('No document, but the request is to not visit the place, so nothing to do');
        return successResponse(username, placeId, visited);
      } else {
        console.log('No document exists, writing a new one');
        await writeNewPlacesVisitedDocument(userId, requestBody.placeType, placeId);
        console.log('Wrote new document');
        return successResponse(username, placeId, visited);
      }
    } else {
      const placeInDocument = data.Item.PlacesVisited.find(pv => pv.Id === placeId);
      if ( (visited && placeInDocument) || (!visited && !placeInDocument)) {
        console.log('Didn\'t need to write document');
        return successResponse(username, placeId, visited);
      } else {
        if (visited) {
          data.Item.PlacesVisited.push({Id: placeId});
        } else {
          data.Item.PlacesVisited = data.Item.PlacesVisited.filter(pv => pv.Id !== placeId);
        }
        await updatePlacesVisitedDocument(data.Item);
        console.log('Successfuly updated document');
        return successResponse(username, placeId, visited);
      }
    }
  } catch (err) {
    console.error(err);
    return errorResponse('Error getting document');
  }
};

const successResponse = (username, placeId, visited) => {
  return {
    statusCode: 200,
    body: JSON.stringify({
      username,
      placeId,
      visited
    }),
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

const getPlacesVisited = (userId, placeType) => {
  return ddb.send(new GetCommand({
    TableName: placesVisitedTableName,
    Key: {
      UserId: userId,
      PlaceType: placeType
    },
    ConsistentRead: true
  }));
};

const writeNewPlacesVisitedDocument = (userId, placeType, placeId) => {
  return ddb.send(new PutCommand({
    TableName: placesVisitedTableName,
    Item: {
      UserId: userId,
      PlaceType: placeType,
      PlacesVisited: [{
        Id: placeId
      }],
      CreatedAt: new Date().toISOString(),
      UpdatedAt: new Date().toISOString()
    }
  }));
};

const updatePlacesVisitedDocument = (newDocument) => {
  newDocument.UpdatedAt = new Date().toISOString();
  return ddb.send(new PutCommand({
    TableName: placesVisitedTableName,
    Item: newDocument
  }));
}
