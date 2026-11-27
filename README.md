This is the back end code for the Coordinate Commons application (https://www.coordinatecommons.com/app)

From a technical perspective - this repo is a collection of lambda functions for saving/retrieving data for the coordinate commons application. Users and login sessions are managed with AWS Cognito. The lambdas are called through API Gateway with a Cognito Authorizor in the middle. There is no local deployment, for now I am just manually setting things up in the AWS console, and copying/pasting the lambda code in the AWS editor. (SAM coming soon) The front end is a React application that uses Google Maps and calls the lambdas here. See the front end code at https://github.com/brentsowers1/coordinatecommons-frontend.

To read more about me, visit https://www.coordinatecommons.com.

## US county boundaries

The design and deployment instructions for the dynamic US county boundary service are maintained in:

- [Technical design](docs/us-county-boundaries-design.md)
- [Backend runbook](docs/county-boundaries-runbook.md)

The runbook covers the versioned Census import, private S3 artifacts, GetCountyBoundaries Lambda, and the manually configured public API Gateway/WAF protections. Complete that backend runbook before beginning the related frontend work.
