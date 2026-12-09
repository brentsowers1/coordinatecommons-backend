This is the back end code for the Coordinate Commons application (https://www.coordinatecommons.com/app)

From a technical perspective - this repo is a collection of lambda functions for saving/retrieving data for the coordinate commons application. Users and login sessions are managed with AWS Cognito. The lambdas are called through API Gateway with a Cognito Authorizor in the middle. There is no local deployment, for now I am just manually setting things up in the AWS console, and copying/pasting the lambda code in the AWS editor. (SAM coming soon) The front end is a React application that uses Google Maps and calls the lambdas here. See the front end code at https://github.com/brentsowers1/coordinatecommons-frontend.

To read more about me, visit https://www.coordinatecommons.com.

## Place boundaries

The boundary data build for counties, states and countries lives in `scripts/boundaries/`; see the [technical design](docs/place-boundaries-design.md). Canadian provinces are not built for now.

```bash
npm install
npm run boundaries:download   # pinned sources into generated/boundaries/sources/
npm run boundaries:build      # the release in scripts/boundaries/config.mjs
npm test
```


Deployment scripts, SAM/CloudFormation configuration, the deployment runbook, and operational verification are maintained in the sibling `coordinatecommons-backend-deployment` repository.
