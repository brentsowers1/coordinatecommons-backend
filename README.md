This is the back end code for the Coordinate Commons application (https://www.coordinatecommons.com/app)

From a technical perspective - this repo is a collection of lambda functions for saving/retrieving data for the coordinate commons application. Users and login sessions are managed with AWS Cognito. The lambdas are called through API Gateway with a Cognito Authorizor in the middle. There is no local deployment, for now I am just manually setting things up in the AWS console, and copying/pasting the lambda code in the AWS editor. (SAM coming soon) The front end is a React application that uses Google Maps and calls the lambdas here. See the front end code at https://github.com/brentsowers1/coordinatecommons-frontend.

To read more about me, visit https://www.coordinatecommons.com.

## US county boundaries

The county-boundary Lambda source, data-build tooling, and [technical design](docs/us-county-boundaries-design.md) are maintained here.

Deployment scripts, SAM/CloudFormation configuration, the deployment runbook, and operational verification are maintained in the sibling `coordinatecommons-backend-deployment` repository.
